// The Amazon DCV web client and UI SDK ship as plain browser JavaScript inside
// `bedrock-agentcore`. They are aliased in next.config.ts; these declarations
// only give the SDK's live-view component the imports it expects.
declare module "dcv" {
  const dcv: any;
  export default dcv;
}

declare module "dcv-ui" {
  import type { ComponentType } from "react";
  export const DCVViewer: ComponentType<any>;
}