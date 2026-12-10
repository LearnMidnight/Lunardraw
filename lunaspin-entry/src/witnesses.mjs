// LunaSpin private entry: the witnesses (the private inputs a proof is made from).
//
// Private state of whoever runs a circuit:
// - the issuer (LunaSpin) sets `issuerSecret` (addPass, close);
// - an entrant sets `passSecret` (enter). Their device works out the path from its own copy of
//   the contract's public state, so the pass's place in the tree is never sent anywhere;
// - a winner sets `ticketSecret` (claim).

export const entryWitnesses = {
  issuerSecret({ privateState }) {
    if (!privateState.issuerSecret) throw new Error('LunaSpin entry: no issuer secret in private state');
    return [privateState, privateState.issuerSecret];
  },

  passSecret({ privateState }) {
    if (!privateState.passSecret) throw new Error('LunaSpin entry: no pass secret in private state');
    return [privateState, privateState.passSecret];
  },

  ticketSecret({ privateState }) {
    if (!privateState.ticketSecret) throw new Error('LunaSpin entry: no ticket secret in private state');
    return [privateState, privateState.ticketSecret];
  },

  passPath({ privateState, ledger }, leaf) {
    // a path worked out earlier may be supplied (it stays valid: the tree keeps its old roots)
    const path = privateState.passPath ?? ledger.passes.findPathForLeaf(leaf);
    if (!path) throw new Error('LunaSpin entry: this pass is not on the list');
    return [privateState, path];
  },
};
