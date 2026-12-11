// The production guard: a live key does not start this server unless the operator said so, in words.
//
// WHY it exists: a `fs_live_` key spends real money from the organisation's wallet on every billable call. The server
// is normally launched from a snippet pasted into an assistant's settings, with the key in the environment, so "a live
// key is present" is not a decision anyone took. `--allow-production` is that decision, written beside the command that
// starts the server, where the person who owns the wallet can read it.
//
// WHY at start and not on each call: the environment is fixed by the key's prefix for the life of the process, so there
// is nothing left to decide later. Refusing at start also means the operator reads the reason on stderr, at the
// command line, rather than hearing about it from a model at its first call. Rejected: a check in `before`, which would
// let the server start, answer `initialize` and list tools it will not let anyone use.
//
// This guard only decides whether production may be used at all. What an allowed production session may spend is the
// `spend` guard's business.

import { StartupRefused, type Guard } from '../contract'

export const productionGuard: Guard = {
  name: 'production',
  onStart(config, environment) {
    if (environment === 'production' && !config.allowProduction) {
      throw new StartupRefused(
        'This is a production key (fs_live_). Start with --allow-production to use it; every call then spends real money from your wallet.',
      )
    }
  },
}
