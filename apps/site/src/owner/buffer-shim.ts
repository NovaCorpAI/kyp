// The Stellar SDK expects Node's Buffer as a global. Browsers do not have one.
import { Buffer } from "buffer";

const scope = globalThis as { Buffer?: typeof Buffer };
scope.Buffer ??= Buffer;
