// One local reservation, including asynchronous file/microphone preparation.
// The server still enforces availability across clients and tabs.
export function createP2PSlot() {
  let owner = null;
  return {
    get busy() { return owner !== null; },
    acquire() {
      if (owner !== null) return null;
      const token = Symbol();
      owner = token;
      return () => { if (owner === token) owner = null; };
    },
  };
}
