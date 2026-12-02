/**
 * Global test setup: outbound `fetch` throws unless a test installs a fake
 * transport. This makes "the suite never touches the live network" a property
 * of the harness rather than a promise in a README.
 */

import { afterEach } from "vitest";

import { blockNetwork } from "./helpers/fetchFake";

blockNetwork();

afterEach(() => {
  blockNetwork();
});
