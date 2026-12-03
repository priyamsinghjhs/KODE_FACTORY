// Real LangGraph state-graph orchestration powered by @langchain/langgraph/web (edge/Workers compatible).
// Supports both explicit Annotation.Root schemas (for typed multi-agent channels and Send fan-out)
// and schema-less partial-merge graphs.
import {
  Annotation,
  END,
  START,
  Send,
  StateGraph as LangGraphStateGraph,
} from "@langchain/langgraph/web";

export { Annotation, END, START, Send, LangGraphStateGraph };

const DynamicState = Annotation.Root({
  __bag: Annotation({
    reducer: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
    default: () => ({}),
  }),
});

export class StateGraph {
  constructor(schema = null) {
    this.schema = schema;
    this.nodes = new Map();
    this.edges = [];
    this.conditional = [];
  }

  addNode(name, fn) {
    this.nodes.set(name, fn);
    return this;
  }

  addEdge(from, to) {
    this.edges.push([from, to]);
    return this;
  }

  addConditionalEdges(from, router) {
    this.conditional.push([from, router]);
    return this;
  }

  compile(compileOpts = {}) {
    const { schema, nodes, edges, conditional } = this;
    return {
      async invoke(initial = {}, { recursionLimit = 25, onNode, ...rest } = {}) {
        const lg = new LangGraphStateGraph(schema || DynamicState);

        for (const [name, fn] of nodes.entries()) {
          lg.addNode(name, async (rawState, config) => {
            const view = schema ? rawState : (rawState.__bag || {});
            if (onNode) await onNode({ phase: "start", node: name, state: view });
            const started = Date.now();
            const update = (await fn(view, config)) || {};
            const ms = Date.now() - started;
            const nextView = schema ? { ...view, ...update } : { ...view, ...update };
            if (onNode) await onNode({ phase: "end", node: name, state: nextView, ms });
            return schema ? update : { __bag: update };
          });
        }

        for (const [from, to] of edges) lg.addEdge(from, to);
        for (const [from, router] of conditional) {
          lg.addConditionalEdges(from, (rawState) => router(schema ? rawState : (rawState.__bag || {})));
        }

        const compiled = lg.compile(compileOpts);
        try {
          const out = await compiled.invoke(schema ? initial : { __bag: initial }, { recursionLimit, ...rest });
          return schema ? out : (out.__bag || {});
        } catch (err) {
          if (err?.name === "GraphRecursionError" || /Recursion limit/i.test(err?.message || "")) {
            throw new Error(`Graph exceeded ${recursionLimit} steps (${err.message})`);
          }
          throw err;
        }
      },
    };
  }
}
