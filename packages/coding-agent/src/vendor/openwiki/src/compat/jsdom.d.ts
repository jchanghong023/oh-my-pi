/**
 * Minimal ambient shape for the optional jsdom peer used by Mermaid's headless
 * DOM shim. No @types/jsdom dependency is required for the vendored core.
 */
declare module "jsdom" {
  export class JSDOM {
    constructor(html?: string);
    readonly window: { document: unknown };
  }
}
