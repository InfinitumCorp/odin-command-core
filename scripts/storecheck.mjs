// Isolated check: does a freshly-minted code validate against the same store?
import { OperatorStore } from "../src/server/operatorStore.ts";
const store = new OperatorStore(process.env.ODIN_OPERATOR_STORE);
const code = store.reset("CDR-1");
console.log("issued:", code);
const op = store.find("CDR-1");
console.log("found:", op?.id, op?.role, "code-hash-present:", !!op?.code);
console.log("codeMatches immediately:", store.codeMatches(op, code, new Date()));
