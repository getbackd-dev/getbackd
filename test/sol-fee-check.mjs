// Offline test: "Pay with wallet" stops early, with a plain next step, when the supporter's wallet
// can't cover the network fee, and asks only for the SOL a payment really needs.
//   ~0.001 SOL when the developer's USDC account exists; ~0.0031 SOL when it must be created.
process.env.BACKD_QUIET = '1';
import { generateKeyPairSigner } from '@solana/kit';
const { chain } = await import('../src/solana.mjs');
const { buildPayTx, SOL_NEEDED, SOL_NEEDED_NEW_ACCOUNT, NOT_ENOUGH_SOL } = await import('../src/paytx.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const addr = async () => (await generateKeyPairSigner()).address;

const [supporter, developer, reference] = await Promise.all([addr(), addr(), addr()]);
const req = { amountAsked: 5, recipient: developer, reference };
let sol = 0n, devAccount = true;
chain.solBalance = async () => sol;
chain.tokenBalance = async () => 100_000_000n; // 100 USDC
chain.accountOwner = async () => (devAccount ? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' : null);
chain.recentPriorityFees = async () => [];
chain.latestBlockhash = async () => ({ blockhash: await addr(), lastValidBlockHeight: 100n });
const tryBuild = async () => { try { return await buildPayTx(req, supporter); } catch (e) { return e; } };

check('floor covers the rent-exempt minimum (890,880) + the largest fee (85,000)', SOL_NEEDED >= 890_880n + 85_000n, String(SOL_NEEDED));
check('new-account floor also covers the USDC account rent (2,039,280)', SOL_NEEDED_NEW_ACCOUNT >= 890_880n + 85_000n + 2_039_280n, String(SOL_NEEDED_NEW_ACCOUNT));
check('the message says what to do, and no banned words', /Swap .* USDC to SOL/.test(NOT_ENOUGH_SOL) && !/donat|tip\b/i.test(NOT_ENOUGH_SOL));

sol = 0n;
let r = await tryBuild();
check('no SOL: stopped before the wallet opens', r.code === 'not_enough_sol' && r.message === NOT_ENOUGH_SOL, r.code);
sol = 1_000_000n;
r = await tryBuild();
check('0.001 SOL and the developer already has a USDC account: payment is built', !!r.transaction, r.code ?? 'built');
sol = 999_999n;
r = await tryBuild();
check('just under 0.001 SOL: stopped', r.code === 'not_enough_sol', r.code);
devAccount = false; sol = 1_000_000n;
r = await tryBuild();
check('0.001 SOL but the developer USDC account must be created: stopped', r.code === 'not_enough_sol', r.code);
sol = 3_100_000n;
r = await tryBuild();
check('0.0031 SOL and the account must be created: payment is built', !!r.transaction, r.code ?? 'built');
chain.accountOwner = async () => { throw new Error('rpc down'); }; sol = 1_000_000n;
r = await tryBuild();
check('chain unsure about the developer account: asks for the higher amount (safe side)', r.code === 'not_enough_sol', r.code);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
