// Stand-in for a supporter's wallet (Phantom/Solflare do the same thing), for tests on devnet:
// read the Solana Pay link, let the supporter name a price, sign and send. Uses Solana Kit.
import fs from 'fs';
import {
  address, AccountRole, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, signTransactionMessageWithSigners,
  getSignatureFromTransaction, getBase64EncodedWireTransaction, createKeyPairSignerFromBytes, lamports,
} from '@solana/kit';
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS, getTransferCheckedInstruction, getCreateAssociatedTokenIdempotentInstruction } from '@solana-program/token';
import { getTransferSolInstruction } from '@solana-program/system';
import { rpc, chain, parseSolanaPayUrl } from '../src/solana.mjs';

// A test wallet from keys/<name>.json (the 64-byte secret key array). Fake money only.
export const loadKey = n => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(fs.readFileSync(`${process.env.BACKD_KEYS || 'keys'}/${n}.json`))));
export const ata = async (owner, mint) => (await findAssociatedTokenPda({ owner: address(String(owner)), mint: address(String(mint)), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];

// Waits until a signature is confirmed, by polling over plain HTTP (no websockets).
export async function confirm(sig, maxSec = 90) {
  for (let i = 0; i < maxSec; i++) {
    const { value: [st] } = await rpc.getSignatureStatuses([sig]).send();
    if (st?.err) throw new Error('transaction failed: ' + JSON.stringify(st.err, (k, v) => typeof v === 'bigint' ? String(v) : v));
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('not confirmed after 90s: ' + sig);
}
// Signs (with the given signers) and sends a list of instructions, then waits for confirmation.
export async function sendIxs(feePayer, ixs) {
  const bh = await chain.latestBlockhash();
  const msg = pipe(createTransactionMessage({ version: 0 }), m => setTransactionMessageFeePayerSigner(feePayer, m),
    m => setTransactionMessageLifetimeUsingBlockhash(bh, m), m => appendTransactionMessageInstructions(ixs, m));
  return sendSigned(await signTransactionMessageWithSigners(msg));
}
export async function sendSigned(tx) {
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
  return confirm(getSignatureFromTransaction(tx));
}
export const sendSol = (from, to, sol) => sendIxs(from, [getTransferSolInstruction({ source: from, destination: address(String(to)), amount: lamports(BigInt(Math.round(sol * 1e9))) })]);

export async function payLink(url, payer, amount, { mintOverride, recipientOverride, decimals = 6, referenceOverride } = {}) {
  const p = parseSolanaPayUrl(url);
  const mint = address(String(mintOverride ?? p.splToken));
  const recipient = address(String(recipientOverride ?? p.recipient));
  const reference = address(String(referenceOverride ?? p.reference[0]));
  const from = await ata(payer.address, mint), to = await ata(recipient, mint);
  const ix = getTransferCheckedInstruction({ source: from, mint, destination: to, authority: payer, amount: BigInt(Math.round(amount * 10 ** decimals)), decimals });
  return sendIxs(payer, [
    getCreateAssociatedTokenIdempotentInstruction({ payer, ata: to, owner: recipient, mint }),
    { ...ix, accounts: [...ix.accounts, { address: reference, role: AccountRole.READONLY }] }, // Solana Pay reference
  ]);
}
