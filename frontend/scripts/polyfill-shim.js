// Injected before the bundle: real process/Buffer polyfills for the
// MeshJS dependency tree (readable-stream reads process.version, etc.).
import process from "process";
import { Buffer } from "buffer";

globalThis.process = process;
globalThis.Buffer = Buffer;
globalThis.global = globalThis;
