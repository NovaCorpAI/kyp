/**
 * The command `conformance.ts --cmd` expects, for this package: one JSON
 * request on stdin, one JSON answer on stdout. Port this file to put another
 * implementation under the same vectors.
 */
import { text } from "node:stream/consumers";
import { reference, type ConformanceRequest } from "./conformance.ts";

console.log(JSON.stringify(await reference(JSON.parse(await text(process.stdin)) as ConformanceRequest)));
