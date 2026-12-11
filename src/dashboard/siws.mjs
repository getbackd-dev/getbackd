// The text a wallet signs to sign in to the Backd dashboard (or to confirm a big change there).
// Format: Sign In With Solana (https://github.com/phantom/sign-in-with-solana), the same text
// createSignInMessageText() in @solana/wallet-standard-util builds. Shared by the browser page and
// the server, so both build exactly the same bytes. It is plain text: signing it is not a
// transaction and cannot move money.
export const FIELD_ORDER = [['uri', 'URI'], ['version', 'Version'], ['chainId', 'Chain ID'], ['nonce', 'Nonce'],
  ['issuedAt', 'Issued At'], ['expirationTime', 'Expiration Time']];

export function signInText(input) {
  let message = `${input.domain} wants you to sign in with your Solana account:\n${input.address}`;
  if (input.statement) message += `\n\n${input.statement}`;
  const fields = FIELD_ORDER.filter(([k]) => input[k]).map(([k, label]) => `${label}: ${input[k]}`);
  if (fields.length) message += `\n\n${fields.join('\n')}`;
  return message;
}
