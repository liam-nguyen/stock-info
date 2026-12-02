/**
 * Global test setup: outbound `fetch` throws unless a test installs a fake
 * transport. This makes "the suite never touches the live network" a property
 * of the harness rather than a promise in a README.
 */

import { afterEach, beforeEach } from "vitest";

import { WatchStore, setStore } from "../src/watch/store";

import { blockNetwork } from "./helpers/fetchFake";

blockNetwork();

afterEach(() => {
  blockNetwork();
});

// Every test starts with an empty in-memory watchlist database (never the production file).
beforeEach(() => {
  setStore(new WatchStore(":memory:"));
});
