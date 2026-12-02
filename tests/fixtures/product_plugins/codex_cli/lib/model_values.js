// The values the model catalog entry of a route's model is written with. They are data, kept apart from the code that
// writes the entry; the plugin VM reads no manifest, so they live here and the manifest's sources cite them.

// The context window, in tokens, the entry declares for the model. Source: the entry the recorded runs used
// (131072 for the cloud model they ran on). A route declares its own window in its endpoint file; until the start
// request carries it, this is the value every route gets.
export const CONTEXT_WINDOW = 131072;

// The efforts the entry offers, each with the words the CLI shows for it: every effort the manifest lets a call ask
// for, so the CLI never refuses an effort Beethoven admitted for a model it was told of. Source: the manifest's effort
// values and the levels of the CLI's bundled catalog (low to ultra).
export const EFFORTS = [
  ["low", "Fast responses with lighter reasoning"],
  ["medium", "Balances speed and reasoning depth for everyday tasks"],
  ["high", "Greater reasoning depth for complex problems"],
  ["xhigh", "Extra high reasoning depth for complex problems"],
  ["max", "Maximum reasoning depth"],
  ["ultra", "The most reasoning the model offers"],
];
