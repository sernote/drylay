'use strict';
// The bounds of a bounded search, for --format agent-v1: pool sizes it may build, and per request the size/seed pairs it
// may run and the engine steps of those runs, the warmup included. samples is how many seeds of one checked size an
// answer lists one by one; a full report lists every run. The legacy search keeps its own bounds.
const CAPACITY = Object.freeze({ minNodes: 1, maxNodes: 256, pairs: 3000, steps: 12000000, samples: 5 });

module.exports = { CAPACITY };
