"use strict";

/**
 * Synthetic Electron preload bridge (CommonJS).
 * Intentionally minimal — not real product code.
 */
const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("oagFixture", {
  ping: () => "pong",
});
