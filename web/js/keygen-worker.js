// Builds a WOTS key set off the main thread.
import { keygen, randomSecret } from "./wots.js";

self.onmessage = (e) => {
  try {
    const secret = e.data.secret || randomSecret();
    const seed = e.data.seed || randomSecret();
    const keys = keygen(secret, seed, (done, total) => { if (done % 8 === 0) self.postMessage({ progress: done / total }); });
    self.postMessage({ keys });
  } catch (err) {
    self.postMessage({ error: String(err && err.message || err) });
  }
};
