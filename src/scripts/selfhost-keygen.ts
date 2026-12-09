// Makes a new self-hosting license signing key.
//
//   npm run selfhost:keygen -- k1
//
// Prints two values:
//  - SELF_HOST_SIGNING_KEY: the PRIVATE key. Put it in Railway's variables for the API
//    and in your password manager. Never commit it, paste it in chat or put it in the app.
//  - the public key: goes in Viewora/player/license-keys.json before building a player
//    release, so players can check licenses signed with this key.
// Keep old public keys in license-keys.json when you rotate: delivered licenses use them.

import { generateSigningKey } from '../selfhost/license.js'

const kid = process.argv[2] || 'k1'
if (!/^[a-z0-9-]{1,32}$/i.test(kid)) {
  console.error('Key id: letters, numbers or dashes, e.g. k1')
  process.exit(1)
}
const { env, publicRaw } = generateSigningKey(kid)
console.log('# PRIVATE: Railway variable for the API (never commit or share)')
console.log(`SELF_HOST_SIGNING_KEY=${env}`)
console.log('')
console.log('# PUBLIC: add to Viewora/player/license-keys.json')
console.log(JSON.stringify({ [kid]: publicRaw }))
