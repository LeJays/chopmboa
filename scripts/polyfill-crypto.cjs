// Polyfill crypto.hash for Node.js < 20 (Freebuff Sites build uses Node 18).
// Vite uses crypto.hash to generate worker bundle URLs; createHash exists
// on every Node version, so this keeps the build working on older runtimes.
const crypto = require("crypto");
if (typeof crypto.hash !== "function") {
  crypto.hash = function hash(algorithm, data, encoding) {
    return crypto.createHash(algorithm).update(data).digest(encoding || "hex");
  };
}
module.exports = crypto;