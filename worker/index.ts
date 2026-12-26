import { WorkerEntrypoint } from 'cloudflare:workers';
import { PaymentError, paymentMethod, usdcStatus as getUsdcStatus, stripeRequest, connectedSeller, verifyPaymentEvent, fulfillCheckout } from './stripe-payments';
import { Hono } from 'hono';

import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { sites, lifetime, offer } from './handoff';
import { SPA_HTML } from './spa_html';
import { AccessToken } from 'livekit-server-sdk';
import bcrypt from 'bcryptjs';
import { createPublicClient, encodeFunctionData, http, keccak256, parseAbi, stringToHex } from 'viem';
import { arbitrum } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { detectPayment, matchesPayment, settleCrypto } from './crypto-settlement';

export interface Env {
  DB: D1Database;
  NEU: D1Database;
  FIELD: D1Database;
  AUTH_LIMIT: {limit(input:{key:string}):Promise<{success:boolean}>};
  IMAGES: R2Bucket;
  NEU_MEDIA: R2Bucket;
  JWT_SECRET: string;
  STRIPE_SECRET_KEY: string;
  STRIPE_CHECKOUT_WEBHOOK_SECRET: string;
  APP_URL: string;
  LIVE_ROOM: DurableObjectNamespace;
  LIVEKIT_API_KEY: string;
  LIVEKIT_API_SECRET: string;
  LIVEKIT_WS_URL: string;
  STRIPE_CONNECT_WEBHOOK_SECRET?: string;
  ARBITRUM_RPC_URL?: string;
  CRYPTO_SPLIT_CONTRACT?: string;
  CRYPTO_QUOTE_PRIVATE_KEY?: string;
  CRYPTO_USDC_ADDRESS?: string;
  CRYPTO_USDT_ADDRESS?: string;
  CRYPTO_DAI_ADDRESS?: string;
}

const BLOCKED_GIFT_COUNTRIES = ['HK'];
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const TX_HASH = /^0x[a-fA-F0-9]{64}$/;
const HANDLE = /^[A-Za-z0-9._-]{1,80}$/;
const NO_WHITESPACE = /\s/;
const ARBITRUM_TOKEN_ADDRESSES = {
  USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  USDT: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
  DAI: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
} as const;
const CRYPTO_ABI = parseAbi([
  'function splitA((bytes32 orderId,bytes32 itemId,bytes32 readerRef,address writer,address token,uint256 tokenAmount,uint64 deadline,uint256 nonce) purchase, bytes signature)',
  'function splitB((bytes32 orderId,bytes32 itemId,bytes32 readerRef,address writer,address token,uint256 tokenAmount,uint64 deadline,uint256 nonce) purchase, bytes signature)',
  'function splitCustom((bytes32 orderId,bytes32 itemId,bytes32 readerRef,address writer,address token,uint256 tokenAmount,uint64 deadline,uint256 nonce) purchase, uint16 platformBps, bytes signature)',
  'function decimals() view returns (uint8)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'event CryptoCustomPurchase(bytes32 indexed orderId, bytes32 indexed itemId, bytes32 indexed readerRef, address payer, address writer, address token, uint8 splitId, uint256 tokenAmount, uint256 platformAmount)',
]);

function normalizeEvmAddress(value?: string): `0x${string}` | null {
  if (!value) return null;
  const raw = value.trim().replace(/^(["'])(.*)\1$/, '$2');
  const address = /^0x/i.test(raw) ? raw : `0x${raw}`;
  return EVM_ADDRESS.test(address) ? address as `0x${string}` : null;
}

function cryptoSplitContract(env: Env): `0x${string}` | null {
  return normalizeEvmAddress(env.CRYPTO_SPLIT_CONTRACT);
}

function cryptoQuotePrivateKey(env: Env): `0x${string}` | null {
  const raw = env.CRYPTO_QUOTE_PRIVATE_KEY?.trim().replace(/^(["'])(.*)\1$/, '$2');
  if (!raw) return null;
  const key = /^0x/i.test(raw) ? raw.slice(2) : raw;
  return /^[a-fA-F0-9]{64}$/.test(key) ? `0x${key}` : null;
}

function cryptoTokenAddress(env: Env, symbol: string): `0x${string}` | null {
  const envSymbol = symbol === 'USDT0' ? 'USDT' : symbol;
  const address = envSymbol === 'USDC' ? env.CRYPTO_USDC_ADDRESS : envSymbol === 'USDT' ? env.CRYPTO_USDT_ADDRESS : envSymbol === 'DAI' ? env.CRYPTO_DAI_ADDRESS : undefined;
  return normalizeEvmAddress(address) ?? ARBITRUM_TOKEN_ADDRESSES[envSymbol as keyof typeof ARBITRUM_TOKEN_ADDRESSES] ?? null;
}

function configuredCryptoTokens(env: Env): string[] {
  return ['USDC', 'USDT0', 'DAI'].filter(symbol => cryptoTokenAddress(env, symbol) !== null);
}

function cryptoConfigured(env: Env): boolean {
  return !!(cryptoSplitContract(env) && cryptoQuotePrivateKey(env) && configuredCryptoTokens(env).length > 0);
}

function cryptoClient(env: Env) {
  return createPublicClient({ chain: arbitrum, transport: http(env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc') });
}

function bytes32Ref(value: string): `0x${string}` {
  return keccak256(stringToHex(value));
}

const app = new Hono<{ Bindings: Env; Variables: { userId: number; username: string; publicName: string } }>();

app.onError((error, c) => {
  if (error instanceof PaymentError) return c.json({ error: error.message }, error.status as any);
  console.error('Request failed:', error.message);
  return c.json({ error: 'The request could not be completed. Please try again.' }, 500);
});

app.all('/api/auth/offer',c=>offer(c.req.raw,async()=>{
  const user=await sessionUser(c);
  return user?{username:user.username,marker:'j:'+user.id}:null;
},(marker,target)=>issue(c.env,marker,target)));
app.use('/api/*', async(c,next)=>{
  if(!['GET','HEAD'].includes(c.req.method) && !['/api/stripe/connect-webhook','/api/stripe/checkout-webhook'].includes(c.req.path) && c.req.header('Origin')!==new URL(c.req.url).origin)
    return c.json({error:'Invalid origin'},403);
  await next();
  if(c.res.status!==101 && (c.req.header('Cookie') || c.req.path.startsWith('/api/auth/'))) c.header('Cache-Control','private, no-store');
});

app.use('/api/crypto/*', (c) => c.json({ error: 'Crypto payments are currently unavailable.' }, 503));
app.use('/api/profile/crypto-wallet', (c) => c.json({ error: 'Creator crypto payouts are currently unavailable.' }, 503));

// ── Password hashing ──
async function hashPassword(password: string): Promise<string> {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try { return bcrypt.compareSync(password, stored); } catch { return false; }
}

const cookieName='__Host-jothable_session';
async function digest(value:string){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
}
async function sessionUser(c:any){
  const key=getCookie(c,cookieName);
  if(!key)return null;
  return c.env.DB.prepare('SELECT u.id,u.username,u.display FROM app_sessions s JOIN user u ON u.id=s.uid WHERE s.sid=? AND s.expires>? AND NOT COALESCE(u.deactivated,0)').bind(await digest(key),Date.now()).first();
}
async function startSession(c:any,uid:number){
  const key=crypto.randomUUID()+crypto.randomUUID(), maxAge=lifetime();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM app_sessions WHERE expires<=? OR sid=?').bind(Date.now(),await digest(getCookie(c,cookieName)||'')),
    c.env.DB.prepare('INSERT INTO app_sessions VALUES(?,?,?)').bind(await digest(key),uid,Date.now()+maxAge*1000)
  ]);
  setCookie(c,cookieName,key,{httpOnly:true,secure:true,sameSite:'Lax',path:'/',maxAge});
}
async function optionalAuth(c:any,next:any){
  const u=await sessionUser(c);
  if(u){c.set('userId',u.id);c.set('username',u.username);c.set('publicName',u.display)}
  return next();
}
async function authMiddleware(c:any,next:any){
  return optionalAuth(c,()=>c.get('userId')?next():c.json({error:'Unauthorized'},401));
}
async function issue(e:Env,marker:string,target:string){
  if(!sites.includes(target)||!/^j:[0-9]+$/.test(marker))return null;
  const code=crypto.randomUUID();
  await e.DB.batch([
    e.DB.prepare('DELETE FROM sign_in_codes WHERE expires<=?').bind(Date.now()),
    e.DB.prepare('INSERT INTO sign_in_codes VALUES(?,?,?,?)').bind(await digest(code),Number(marker.slice(2)),target,Date.now()+30000)
  ]);
  return code;
}
async function redeem(e:Env,code:string,target:string){
  if(!code||!sites.includes(target))return null;
  const grant=await e.DB.prepare('DELETE FROM sign_in_codes WHERE digest=? AND target=? AND expires>? RETURNING uid').bind(await digest(code),target,Date.now()).first<{uid:number}>();
  if(!grant)return null;
  const u=await e.DB.prepare('SELECT id,username,password,deactivated FROM user WHERE id=? AND NOT COALESCE(deactivated,0)').bind(grant.uid).first<Account>();
  if(!u)return null;
  if(target==='https://neu.jothable.online')await mirror(e,u);
  return {id:u.id,username:u.username};
}
app.post('/api/auth/continue',async c=>{
  const u=await redeem(c.env,(await c.req.json()).code,new URL(c.req.url).origin);
  if(!u)return c.json({error:'Sign in again.'},401);
  await startSession(c,u.id);
  return c.json({username:u.username});
});
app.post('/api/auth/logout',async c=>{
  await c.env.DB.prepare('DELETE FROM app_sessions WHERE sid=?').bind(await digest(getCookie(c,cookieName)||'')).run();
  deleteCookie(c,cookieName,{path:'/',secure:true,httpOnly:true,sameSite:'Lax'});
  return c.json({ok:true});
});

// ── Word count helper ──
function wordCount(text: string): number {
  if (!text) return 0;
  return text.replace(/<[^>]*>/g, ' ').replace(/[#*>`~\[\]{}|]/g, ' ').replace(/\s+/g, ' ').trim().split(/\s+/).filter(w => w.length > 0).length;
}

// ═══════════════════════════════════════════
// LIVEKIT TOKEN HELPER
// ═══════════════════════════════════════════

async function createLiveKitToken(apiKey: string, apiSecret: string, identity: string, roomName: string, canPublish: boolean): Promise<string> {
  const at = new AccessToken(apiKey, apiSecret, { identity, ttl: '30m' });
  at.addGrant({ room: roomName, roomJoin: true, canPublish, canSubscribe: true });
  return await at.toJwt();
}

// ═══════════════════════════════════════════
// AUTH
// ═══════════════════════════════════════════


const passwordOK = (p:unknown):p is string => typeof p==='string' && Array.from(p).length>=6 && /[0-9]/.test(p) && new TextEncoder().encode(p).length<=72;
const policy = 'Use at least 6 characters including a digit (maximum 72 UTF-8 bytes).';
type Account = {id:number, username:string, password:string, deactivated:number};
async function available(e:Env,name:string) {
  const found=await Promise.all([
    e.DB.prepare('SELECT 1 FROM user WHERE username=? COLLATE NOCASE'),
    e.NEU.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE'),
    e.FIELD.prepare('SELECT 1 FROM players WHERE name=? COLLATE NOCASE')
  ].map(q=>q.bind(name).first()));
  return !found.some(Boolean);
}
// The salt marker is a stable link to the source. Never replace an unrelated local identity.
async function mirror(e:Env,u:Account,recovery?:{hash:string|null,salt:string|null}) {
  const marker='j:'+u.id;
  const name=u.username.toLowerCase();
  // Legacy Neu names may belong to another person. The prefix cannot be registered.
  const occupied=await e.NEU.prepare("SELECT 1 FROM users WHERE username=? AND password_salt<>?").bind(u.username,marker).first();
  const neuName=occupied?'@shared:'+u.username:u.username;
  await Promise.all([
    e.NEU.prepare(`INSERT INTO users(id,username,password_hash,password_salt,recovery_hash,recovery_salt,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash,
      session_version=session_version+1 WHERE password_salt=excluded.password_salt AND password_hash<>excluded.password_hash`)
      .bind(crypto.randomUUID(),neuName,u.password,marker,recovery?.hash??null,recovery?.salt??null,Date.now()).run(),
    e.FIELD.prepare(`INSERT INTO players(name,salt,digest) VALUES(?,?,?) ON CONFLICT(name)
      DO UPDATE SET digest=excluded.digest WHERE salt=excluded.salt AND digest<>excluded.digest`)
      .bind(name,marker,u.password).run()
  ]);
}
async function backfill(e:Env){
  if(await e.DB.prepare("SELECT 1 FROM account_jobs WHERE job='initial'").first())return;
  const {results}=await e.DB.prepare('SELECT id,username,password FROM user').all<Account>();
  for(const u of results)await mirror(e,u);
  await e.DB.prepare("INSERT OR IGNORE INTO account_jobs VALUES('initial')").run();
}
async function create(e:Env,name:string,pwd:string,display:string,wallet:string|null,recovery?:{hash:string|null,salt:string|null}){
  if(!/^[a-zA-Z0-9_]{3,24}$/.test(name))return {error:'Use 3–24 letters, numbers or underscores.'};
  if(!passwordOK(pwd))return {error:policy};
  if(!await available(e,name))return {error:'Username is taken.'};
  const digest=await hashPassword(pwd);
  const u=await e.DB.prepare('INSERT OR IGNORE INTO user(username,display,password,arbitrum_wallet,crypto_okay) VALUES(?,?,?,?,?) RETURNING id,username,password')
    .bind(name,display,digest,wallet,wallet?1:0).first<Account>();
  if(!u)return {error:'Username or display name already taken.'};
  await mirror(e,u,recovery);
  return {id:u.id};
}
async function change(e:Env,id:number,pwd:string){
  const u=await e.DB.prepare('UPDATE user SET password=? WHERE id=? RETURNING id,username,password').bind(await hashPassword(pwd),id).first<Account>();
  if(!u)throw Error('Missing account');
  await e.DB.batch(['app_sessions','sign_in_codes'].map(t=>e.DB.prepare('DELETE FROM '+t+' WHERE uid=?').bind(id)));
  await mirror(e,u);
  await e.FIELD.prepare('DELETE FROM sessions WHERE name=?').bind(u.username.toLowerCase()).run();
}
// Private RPC only. Never return the password verifier.
export class Accounts extends WorkerEntrypoint<Env>{
  async fieldPassword(name:string,marker:string,previous:string,pwd:string,recovering:boolean){
    if(!passwordOK(pwd))return false;
    const u=await this.env.DB.prepare('SELECT id,totp_enabled FROM user WHERE username=? COLLATE NOCASE AND password=? AND coalesce(deactivated,0)=0').bind(name,previous).first<{id:number,totp_enabled:number}>();
    if(!u||marker!=='j:'+u.id)return false;
    if(recovering&&u.totp_enabled)return false;
    await change(this.env,u.id,pwd);
    return true;
  }
  issue(marker:string,target:string){return issue(this.env,marker,target)}
  redeem(code:string,target:string){return redeem(this.env,code,target)}
  available(name:string){return available(this.env,name)}
  register(name:string,pwd:string,recovery?:{hash:string|null,salt:string|null}){
    return create(this.env,name,pwd,'reader_'+crypto.randomUUID().slice(0,12),null,recovery);
  }
  async provisionNeu(name:string,pwd:string){
    const u=await this.env.DB.prepare('SELECT id,username,password,deactivated FROM user WHERE username=? COLLATE NOCASE').bind(name).first<Account>();
    if(!u||u.deactivated||typeof pwd!=='string'||!await verifyPassword(pwd,u.password))return null;
    await mirror(this.env,u);
    return u.id;
  }
  async authenticate(name:string,pwd:string,marker:string){
    const u=await this.env.DB.prepare('SELECT id,username,password,deactivated FROM user WHERE username=? COLLATE NOCASE').bind(name).first<Account>();
    return !!u && !u.deactivated && marker==='j:'+u.id && typeof pwd==='string' && await verifyPassword(pwd,u.password);
  }
  async recoverNeu(id:string,pwd:string,proof:string){
    if(!passwordOK(pwd))return false;
    const row=await this.env.NEU.prepare('SELECT password_salt FROM users WHERE id=? AND recovery_hash=?').bind(id,proof).first<{password_salt:string}>();
    if(!row?.password_salt.startsWith('j:'))return false;
    await change(this.env,Number(row.password_salt.slice(2)),pwd);
    return true;
  }
}
async function resetGrant(e:Env,id:number){
  const ticket=crypto.randomUUID();
  await e.DB.batch([e.DB.prepare('DELETE FROM reset_grants WHERE expires<=? OR uid=?').bind(Date.now(),id),
    e.DB.prepare('INSERT INTO reset_grants VALUES(?,?,?)').bind(ticket,id,Date.now()+300000)]);
  return {verified:true,userId:id,ticket};
}
app.use('/api/auth/*',async(c,next)=>{
  if(c.req.method==='POST'||c.req.path.endsWith('/check/username')){
    const key=(c.req.header('CF-Connecting-IP')||'local')+':'+c.req.path;
    if(!(await c.env.AUTH_LIMIT.limit({key})).success)return c.json({error:'Please wait a minute.'},429);
  }
  await next();
});
app.get('/api/auth/check/username',async c=>{
  const name=c.req.query('username')?.trim();
  if(!name)return c.json({error:'Username required'},400);
  await backfill(c.env);
  c.header('Cache-Control','no-store');
  return c.json({available:await available(c.env,name)});
});

app.get('/api/auth/check/display', async (c) => {
  const display = c.req.query('display');
  const userId = c.req.query('userId');
  if (!display) return c.json({ error: 'Display required' }, 400);
  if (NO_WHITESPACE.test(display)) return c.json({ error: 'Display name cannot contain spaces' }, 400);
  let sql = 'SELECT id FROM user WHERE display = ?';
  const params: any[] = [display];
  if (userId) { sql += ' AND id != ?'; params.push(userId); }
  const existing = await c.env.DB.prepare(sql).bind(...params).first();
  return c.json({ available: !existing });
});

app.post('/api/auth/register', async (c) => {
  const { username, display, password, arbitrumWallet } = await c.req.json();
  if (!username || !display || !password) return c.json({ error: 'All fields required' }, 400);
  if (NO_WHITESPACE.test(username) || NO_WHITESPACE.test(display) || username.trim() !== username || display.trim() !== display) return c.json({ error: 'Username and display name cannot contain spaces.' }, 400);
  if (arbitrumWallet && (typeof arbitrumWallet !== 'string' || !EVM_ADDRESS.test(arbitrumWallet.trim()))) return c.json({error:'Invalid wallet'},400);
  const result=await create(c.env,username,password,display,arbitrumWallet?.trim()||null);
  if(!result.id)return c.json({error:result.error},400);
  const userId=result.id;
  await startSession(c,userId);
  return c.json({ userId, username, publicName: display }, 201);
});

app.post('/api/auth/login', async (c) => {
  const { username, password } = await c.req.json();
  const user = await c.env.DB.prepare('SELECT * FROM user WHERE username = ? COLLATE NOCASE').bind(username).first<any>();
  if (!user || !await verifyPassword(password, user.password)) return c.json({ error: 'Invalid credentials' }, 401);
  if (user.deactivated) return c.json({ error: 'Account is deactivated. Reactivate via /security with your security questions.' }, 403);
  await startSession(c,user.id);
  return c.json({ userId: user.id, username: user.username, publicName: user.display });
});

app.get('/api/auth/status', authMiddleware, async (c) => {
  const user = await c.env.DB.prepare('SELECT id, display, username, introduction, contact, contact_on, totp_enabled, admin FROM user WHERE id = ?').bind(c.get('userId')).first();
  return c.json(user);
});

app.get('/api/auth/questions', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT id, question FROM question ORDER BY id').all();
  return c.json(results);
});

app.post('/api/auth/questions', authMiddleware, async (c) => {
  const { questions } = await c.req.json();
  if (!Array.isArray(questions) || questions.length < 3) return c.json({ error: 'At least 3 security questions required' }, 400);
  const userId = c.get('userId');
  await c.env.DB.prepare('DELETE FROM security WHERE user_id = ?').bind(userId).run();
  for (const q of questions) {
    await c.env.DB.prepare('INSERT INTO security (user_id, question_id, answer) VALUES (?, ?, ?)').bind(userId, q.questionId, q.answer).run();
  }
  return c.json({ message: 'Security questions saved' });
});

app.get('/api/auth/questions/me', authMiddleware, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT s.id, s.question_id, s.answer, q.question FROM security s JOIN question q ON s.question_id = q.id WHERE s.user_id = ?').bind(c.get('userId')).all();
  return c.json(results);
});

app.post('/api/auth/questions/verify', async (c) => {
  const { username, answers } = await c.req.json();
  const user = await c.env.DB.prepare('SELECT id FROM user WHERE username = ?').bind(username).first<{ id: number }>();
  if (!user) return c.json({ error: 'User not found' }, 404);
  const { results } = await c.env.DB.prepare('SELECT question_id, answer FROM security WHERE user_id = ?').bind(user.id).all<{ question_id: number; answer: string }>();
  const correct = new Set<number>();
  for (const a of answers) {
    const found = results.find(r => r.question_id === a.questionId);
    if (found && found.answer.toLowerCase().trim() === a.answer.toLowerCase().trim()) correct.add(found.question_id);
  }
  if (correct.size < 3) return c.json({ error: 'Incorrect answers' }, 401);
  return c.json(await resetGrant(c.env,user.id));
});

app.post('/api/auth/reset-password', async (c) => {
  const {userId,newPassword,ticket}=await c.req.json();
  if(!passwordOK(newPassword))return c.json({error:policy},400);
  if(!ticket||!userId)return c.json({error:'Verify recovery first.'},403);
  const grant=await c.env.DB.prepare('DELETE FROM reset_grants WHERE ticket=? AND uid=? AND expires>? RETURNING uid').bind(ticket,userId,Date.now()).first();
  if(!grant)return c.json({error:'Expired recovery. Verify again.'},403);
  await change(c.env,userId,newPassword);
  return c.json({ message: 'Password reset successful' });
});

// ═══════════════════════════════════════════
// PROFILE
// ═══════════════════════════════════════════

app.get('/api/profile', authMiddleware, async (c) => {
  const user = await c.env.DB.prepare('SELECT id, display, username, introduction, contact, contact_on, totp_enabled, admin, created_at, twitter_username, reddit_username, substack_username FROM user WHERE id = ?').bind(c.get('userId')).first();
  return c.json(user);
});

app.put('/api/profile', authMiddleware, async (c) => {
  const { display, introduction, contact, contact_on, twitter_username, reddit_username, substack_username } = await c.req.json();
  const userId = c.get('userId');
  if (display !== undefined && (!display || NO_WHITESPACE.test(display) || display.trim() !== display)) return c.json({ error: 'Display name cannot be empty or contain spaces.' }, 400);
  if (display) {
    const existing = await c.env.DB.prepare('SELECT id FROM user WHERE display = ? AND id != ?').bind(display, userId).first();
    if (existing) return c.json({ error: 'Display name already taken' }, 409);
  }
  for (const [name, value] of [['twitter_username', twitter_username], ['reddit_username', reddit_username], ['substack_username', substack_username]] as const) {
    if (value !== undefined && value !== null && value !== '' && !HANDLE.test(String(value))) return c.json({ error: `${name.replace('_username', '')} must be a username without spaces.` }, 400);
  }
  const current = await c.env.DB.prepare('SELECT twitter_username, reddit_username, substack_username FROM user WHERE id = ?').bind(userId).first<any>();
  const social = (next: unknown, previous: string | null) => next === undefined ? previous : next || null;
  await c.env.DB.prepare('UPDATE user SET display = COALESCE(?, display), introduction = COALESCE(?, introduction), contact = COALESCE(?, contact), contact_on = COALESCE(?, contact_on), twitter_username = ?, reddit_username = ?, substack_username = ?, updated_at = datetime("now") WHERE id = ?').bind(display, introduction, contact, contact_on, social(twitter_username, current?.twitter_username || null), social(reddit_username, current?.reddit_username || null), social(substack_username, current?.substack_username || null), userId).run();
  return c.json({ message: 'Profile updated' });
});

app.put('/api/profile/crypto-wallet', authMiddleware, async (c) => {
  const { address } = await c.req.json<{ address?: string }>();
  const normalized = address?.trim();
  if (!normalized || !EVM_ADDRESS.test(normalized)) {
    return c.json({ error: 'Enter a valid Arbitrum/EVM wallet address beginning with 0x.' }, 400);
  }
  await c.env.DB.prepare('UPDATE user SET arbitrum_wallet = ?, crypto_okay = 1, updated_at = datetime("now") WHERE id = ?').bind(normalized, c.get('userId')).run();
  return c.json({ address: normalized, cryptoOkay: true });
});

app.delete('/api/profile/crypto-wallet', authMiddleware, async (c) => {
  await c.env.DB.prepare('UPDATE user SET arbitrum_wallet = NULL, crypto_okay = 0, updated_at = datetime("now") WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ address: null, cryptoOkay: false });
});

// Get recently viewed notes for the authenticated user
app.get('/api/profile/recent-views', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const user = await c.env.DB.prepare('SELECT last_view_fiction FROM user WHERE id = ?').bind(userId).first<{ last_view_fiction: string }>();
  if (!user?.last_view_fiction) return c.json({ notes: [] });

  const ids = user.last_view_fiction.split(',').map(Number).filter(id => !isNaN(id));
  if (ids.length === 0) return c.json({ notes: [] });

  // Get the notes in the order they were viewed (most recent first)
  const placeholders = ids.map(() => '?').join(',');
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.word_count, w.story_id, w.free, w.created_at, s.title as story_title, u.display as author_display
     FROM writing w
     JOIN story s ON w.story_id = s.id
     JOIN user u ON s.user_id = u.id
     WHERE w.id IN (${placeholders})`
  ).bind(...ids).all();

  // Sort by the order in last_view_fiction (most recent last → reverse for display)
  const ordered = [];
  for (let i = ids.length - 1; i >= 0; i--) {
    const found = (results as any[]).find(r => r.id === ids[i]);
    if (found) ordered.push(found);
  }

  return c.json({ notes: ordered });
});

// Get user's own notes
app.get('/api/profile/my-notes', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.word_count, w.story_id, w.free, w.created_at, w.live, s.title as story_title
     FROM writing w
     JOIN story s ON w.story_id = s.id
     WHERE s.user_id = ?
     ORDER BY w.updated_at DESC
     LIMIT 100`
  ).bind(userId).all();
  return c.json({ notes: results });
});

// ═══════════════════════════════════════════
// TOTP
// ═══════════════════════════════════════════

app.get('/api/auth/totp/status', authMiddleware, async (c) => {
  const user = await c.env.DB.prepare('SELECT totp_enabled, totp_secret FROM user WHERE id = ?').bind(c.get('userId')).first();
  return c.json({ enabled: user?.totp_enabled, hasSecret: !!user?.totp_secret });
});

// ── TOTP Utilities (HMAC-based, RFC 6238 compliant) ──
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf: Uint8Array): string {
  let result = '';
  let bits = 0, value = 0;
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      result += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) result += BASE32[(value << (5 - bits)) & 31];
  return result;
}

function base32Decode(s: string): Uint8Array {
  const cleaned = s.replace(/[^A-Z2-7]/gi, '').toUpperCase();
  const bytes: number[] = [];
  let bits = 0, value = 0;
  for (const ch of cleaned) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

function generateTOTPSecret(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
}

function intTo8BytesBE(v: number): Uint8Array {
  const b = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) { b[i] = v & 0xff; v >>>= 8; }
  return b;
}

async function totpAtTime(secretBytes: Uint8Array, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secretBytes as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, intTo8BytesBE(counter) as BufferSource));
  const offset = hmac[19] & 0xf;
  const code = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return (code % 1000000).toString().padStart(6, '0');
}

async function verifyTOTP(secretBase32: string, token: string): Promise<boolean> {
  try {
    const secretBytes = base32Decode(secretBase32);
    const counter = Math.floor(Date.now() / 1000 / 30);
    for (let offset = -1; offset <= 1; offset++) {
      if (await totpAtTime(secretBytes, counter + offset) === token) return true;
    }
    return false;
  } catch { return false; }
}

app.post('/api/auth/totp/setup', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const secret = generateTOTPSecret();
  await c.env.DB.prepare('UPDATE user SET totp_secret = ? WHERE id = ?').bind(secret, userId).run();
  const username = c.get('username');
  const uri = `otpauth://totp/Nocative:${encodeURIComponent(username)}?secret=${secret}&issuer=Nocative&algorithm=SHA1&digits=6&period=30`;
  return c.json({ secret, qrUrl: uri });
});

app.post('/api/auth/totp/verify', authMiddleware, async (c) => {
  const { code } = await c.req.json();
  const user = await c.env.DB.prepare('SELECT totp_secret FROM user WHERE id = ?').bind(c.get('userId')).first<{ totp_secret: string }>();
  if (!user?.totp_secret) return c.json({ error: 'TOTP not set up' }, 400);
  const valid = await verifyTOTP(user.totp_secret, code.trim());
  if (!valid) return c.json({ error: 'Invalid code' }, 401);
  await c.env.DB.prepare('UPDATE user SET totp_enabled = 1 WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ message: 'TOTP enabled' });
});

app.post('/api/auth/totp/disable', authMiddleware, async (c) => {
  await c.env.DB.prepare('UPDATE user SET totp_enabled = 0, totp_secret = NULL WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ message: 'TOTP disabled' });
});

// ═══════════════════════════════════════════
// DEACTIVATION / REACTIVATION
// ═══════════════════════════════════════════

app.post('/api/auth/deactivate', authMiddleware, async (c) => {
  const userId = c.get('userId');
  await c.env.DB.prepare('UPDATE user SET deactivated = 1 WHERE id = ?').bind(userId).run();
  return c.json({ message: 'Account deactivated. To reactivate, visit /security and verify your security questions.' });
});

app.post('/api/auth/reactivate', async (c) => {
  const { username, answers, totpCode } = await c.req.json();
  if (!username || !answers || !totpCode) return c.json({ error: 'Username, answers, and TOTP code required' }, 400);

  const user = await c.env.DB.prepare('SELECT * FROM user WHERE username = ? COLLATE NOCASE').bind(username).first<any>();
  if (!user) return c.json({ error: 'User not found' }, 404);
  if (!user.deactivated) return c.json({ error: 'Account is not deactivated' }, 400);
  if (!user.totp_enabled) return c.json({ error: 'TOTP must be enabled to reactivate. Contact support.' }, 400);

  // Verify TOTP
  const valid = await verifyTOTP(user.totp_secret, totpCode.trim());
  if (!valid) return c.json({ error: 'Invalid TOTP code' }, 401);

  // Verify security questions - at least 3 correct, specifically question 3 must be correct
  const { results } = await c.env.DB.prepare('SELECT question_id, answer FROM security WHERE user_id = ?').bind(user.id).all<{ question_id: number; answer: string }>();
  let correct = 0;
  let q3Correct = false;
  for (const a of answers) {
    const found = results.find(r => r.question_id === a.questionId);
    if (found && found.answer.toLowerCase().trim() === a.answer.toLowerCase().trim()) {
      correct++;
      // Question 3 is the third security question (0-indexed: index 2)
      if (a.questionId === answers[2]?.questionId) q3Correct = true;
    }
  }
  // Verify that question 3 (the third answer in order) is correct
  if (answers.length >= 3) {
    const q3Answer = answers[2];
    const q3InDb = results.find(r => r.question_id === q3Answer.questionId);
    if (!q3InDb || q3InDb.answer.toLowerCase().trim() !== q3Answer.answer.toLowerCase().trim()) {
      return c.json({ error: 'Question 3 answer is incorrect. Reactivation requires all questions be answered correctly, especially question 3.' }, 401);
    }
  }

  if (correct < 3) {
    return c.json({ error: 'Incorrect answers. At least 3 security questions must be correct.' }, 401);
  }

  await c.env.DB.prepare('UPDATE user SET deactivated = 0 WHERE id = ?').bind(user.id).run();
  return c.json({ message: 'Account reactivated. You can now log in.' });
});

// ═══════════════════════════════════════════
// STRIPE
// ═══════════════════════════════════════════

// ═══════════════════════════════════════════
// STRIPE CONNECT (Express)
// ═══════════════════════════════════════════

// Check writer's Connect onboarding status (re-checks Stripe API for latest state)
app.get('/api/stripe/connect/status', authMiddleware, async (c) => {
  const user = await c.env.DB.prepare('SELECT stripe_account_id, stripe_enabled FROM user WHERE id = ?').bind(c.get('userId')).first<any>();
  let onboarded = false;
  let usdcEnabled = false;
  let usdcStatus = 'unavailable';
  if (user?.stripe_account_id && user.stripe_enabled !== 0) {
    try {
      const account = await connectedSeller(c.env, user);
      onboarded = true;
      usdcStatus = getUsdcStatus(account);
      usdcEnabled = usdcStatus === 'active';
    } catch (error) { if (!(error instanceof PaymentError) || error.status === 503) throw error; }
  }
  const state = !user?.stripe_account_id ? 'null' : user.stripe_enabled === 0 || !onboarded ? 'disabled' : 'fully connected';
  return c.json({ stripeAccountId: user?.stripe_account_id || null, connected: !!user?.stripe_account_id, onboarded, enabled: user?.stripe_enabled !== 0, state, usdcEnabled, usdcStatus });
});

app.post('/api/stripe/connect/usdc', authMiddleware, async (c) => {
  const seller = await c.env.DB.prepare('SELECT stripe_account_id, stripe_enabled FROM user WHERE id = ?').bind(c.get('userId')).first<any>();
  const account = await connectedSeller(c.env, seller);
  if (getUsdcStatus(account) === 'unavailable') throw new PaymentError('USDC is not available on this connected Stripe account. Card payments and payouts remain active. Accounts outside the US require Stripe private-preview approval.');
  let status = account.capabilities?.crypto_payments;
  if (status !== 'active') {
    const capability = await stripeRequest(c.env, `accounts/${account.id}/capabilities/crypto_payments`, { requested: 'true' });
    status = capability.status;
  }
  if (status === 'active') return c.json({ usdcEnabled: true });
  const link = await stripeRequest(c.env, 'account_links', { account: account.id, type: 'account_onboarding',
    return_url: `${c.env.APP_URL}/profile?connect=success`, refresh_url: `${c.env.APP_URL}/profile?connect=refresh` });
  return c.json({ usdcEnabled: false, url: link.url });
});

app.post('/api/stripe/connect/disable', authMiddleware, async (c) => {
  const account = await c.env.DB.prepare('SELECT stripe_account_id FROM user WHERE id = ?').bind(c.get('userId')).first<{ stripe_account_id: string | null }>();
  if (!account?.stripe_account_id) return c.json({ error: 'No Stripe connection exists.' }, 409);
  await c.env.DB.prepare('UPDATE user SET stripe_enabled = 0, updated_at = datetime("now") WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ state: 'disabled' });
});

app.post('/api/stripe/connect/enable', authMiddleware, async (c) => {
  const account = await c.env.DB.prepare('SELECT stripe_account_id, stripe_onboarded FROM user WHERE id = ?').bind(c.get('userId')).first<{ stripe_account_id: string | null; stripe_onboarded: number | null }>();
  if (!account?.stripe_account_id) return c.json({ error: 'No Stripe connection exists.' }, 409);
  await c.env.DB.prepare('UPDATE user SET stripe_enabled = 1, updated_at = datetime("now") WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ state: account.stripe_onboarded ? 'fully connected' : 'disabled' });
});

app.delete('/api/stripe/connect', authMiddleware, async (c) => {
  const account = await c.env.DB.prepare('SELECT stripe_account_id FROM user WHERE id = ?').bind(c.get('userId')).first<{ stripe_account_id: string | null }>();
  if (!account?.stripe_account_id) return c.json({ error: 'No Stripe connection exists.' }, 409);
  const response = await fetch(`https://api.stripe.com/v1/accounts/${account.stripe_account_id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${c.env.STRIPE_SECRET_KEY}` } });
  const result = await response.json<any>();
  if (!response.ok || result.error) return c.json({ error: result.error?.message || 'Stripe would not disconnect this account.' }, 409);
  await c.env.DB.prepare('UPDATE user SET stripe_account_id = NULL, stripe_onboarded = 0, stripe_enabled = 0, stripe_country = NULL, updated_at = datetime("now") WHERE id = ?').bind(c.get('userId')).run();
  return c.json({ state: 'null' });
});

// Start Stripe Connect Express onboarding
app.post('/api/stripe/connect/onboard', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const username = c.get('username');
  const user = await c.env.DB.prepare('SELECT stripe_account_id FROM user WHERE id = ?').bind(userId).first<{ stripe_account_id: string | null }>();

  let stripeAccountId = user?.stripe_account_id;
  let country = 'US';
  try {
    const body = await c.req.json<{ country?: string }>();
    if (body.country) country = body.country;
  } catch { /* no body or invalid JSON, use default US */ }

  if (!stripeAccountId) {
    const createRes = await fetch('https://api.stripe.com/v1/accounts', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        type: 'express',
        country,
        email: `${username}@nocative.local`,
        'capabilities[card_payments][requested]': 'true',
        'capabilities[transfers][requested]': 'true',
        ...(country === 'US' ? { 'capabilities[crypto_payments][requested]': 'true' } : {}),
        'business_type': 'individual',
        'business_profile[url]': c.env.APP_URL,
        'business_profile[product_description]': 'Content creator on Nocative',
      }).toString(),
    }).then((r: any) => r.json());

    if (createRes.error) return c.json({ error: createRes.error.message || 'Failed to create Stripe account' }, 500);
    stripeAccountId = createRes.id;
    await c.env.DB.prepare('UPDATE user SET stripe_account_id = ?, stripe_country = ?, stripe_enabled = 1 WHERE id = ?').bind(stripeAccountId, createRes.country || country, userId).run();
  }

  const linkRes = await fetch('https://api.stripe.com/v1/account_links', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      account: stripeAccountId,
      'return_url': `${c.env.APP_URL}/profile?connect=success`,
      'refresh_url': `${c.env.APP_URL}/profile?connect=refresh`,
      type: 'account_onboarding',
    }).toString(),
  }).then((r: any) => r.json());

  if (linkRes.error) return c.json({ error: linkRes.error.message || 'Failed to create onboarding link' }, 500);
  return c.json({ url: linkRes.url, stripeAccountId });
});

// Stripe Connect webhook for account.updated
app.post('/api/stripe/connect-webhook', async (c) => {
  try {
    const body = await c.req.text();
    const sig = c.req.header('stripe-signature');
    if (!sig) return c.json({ error: 'No signature' }, 400);

    let event: any;
    try { event = JSON.parse(body); } catch { return c.json({ error: 'Invalid payload' }, 400); }

    if (c.env.STRIPE_CONNECT_WEBHOOK_SECRET) event = await verifyPaymentEvent(body, sig, c.env.STRIPE_CONNECT_WEBHOOK_SECRET);
    if (event.type === 'account.updated') {
      const account = await stripeRequest(c.env, `accounts/${encodeURIComponent(event.data.object.id)}`);
      const accountId = account.id;
      const user = await c.env.DB.prepare('SELECT id FROM user WHERE stripe_account_id = ?').bind(accountId).first<{ id: number }>();
      if (user) {
        const fullyOnboarded = account.charges_enabled && account.payouts_enabled && account.capabilities?.transfers === 'active';
        console.log(`Connect account ${accountId} updated for user ${user.id}: charges=${account.charges_enabled}, payouts=${account.payouts_enabled}, onboarded=${fullyOnboarded}, country=${account.country}`);
        await c.env.DB.prepare('UPDATE user SET stripe_onboarded = ?, stripe_country = ? WHERE id = ?').bind(fullyOnboarded ? 1 : 0, account.country || null, user.id).run();
      }
    }
    return c.json({ received: true });
  } catch (err: any) {
    console.error('POST /api/stripe/connect-webhook error:', err?.message || err);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════
// LIVE STREAMING
// ═══════════════════════════════════════════

// Start a live stream (host only)
app.post('/api/live/start', authMiddleware, async (c) => {
  const { title } = await c.req.json();
  if (!title) return c.json({ error: 'Title required' }, 400);
  const userId = c.get('userId');

  const roomName = `room_${userId}_${Date.now()}`;
  const hostIdentity = `host_${userId}`;
  const livekitToken = await createLiveKitToken(c.env.LIVEKIT_API_KEY, c.env.LIVEKIT_API_SECRET, hostIdentity, roomName, true);

  const result = await c.env.DB.prepare(
    'INSERT INTO live_stream (user_id, title, room_name, livekit_token) VALUES (?, ?, ?, ?)'
  ).bind(userId, title, roomName, livekitToken).run();
  const streamId = result.meta.last_row_id;

  // Start DO 20-min alarm
  const doId = c.env.LIVE_ROOM.idFromName(streamId.toString());
  const stub = c.env.LIVE_ROOM.get(doId);
  await stub.fetch(new Request('http://dummy/start', { method: 'POST' }));

  return c.json({ streamId, roomName, livekitToken, wsUrl: c.env.LIVEKIT_WS_URL }, 201);
});

// End a live stream (host only)
app.post('/api/live/end', authMiddleware, async (c) => {
  const { streamId } = await c.req.json();
  const userId = c.get('userId');

  const stream = await c.env.DB.prepare('SELECT * FROM live_stream WHERE id = ? AND user_id = ?').bind(streamId, userId).first<any>();
  if (!stream) return c.json({ error: 'Stream not found or not yours' }, 404);

  await c.env.DB.prepare('UPDATE live_stream SET active = 0, ended_at = datetime("now") WHERE id = ?').bind(streamId).run();

  // Clear DO chat + cancel alarm
  const doId = c.env.LIVE_ROOM.idFromName(streamId.toString());
  const stub = c.env.LIVE_ROOM.get(doId);
  await stub.fetch(new Request('http://dummy/end', { method: 'POST' }));

  return c.json({ message: 'Stream ended' });
});

// List active streams
app.get('/api/live/active', optionalAuth, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ls.*, u.display as author_display
     FROM live_stream ls
     JOIN user u ON ls.user_id = u.id
     WHERE ls.active = 1
     ORDER BY ls.started_at DESC`
  ).all();
  return c.json({ streams: results });
});

// Get host's active stream (for resume/reconnect after refresh)
app.get('/api/live/active/mine', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const stream = await c.env.DB.prepare(
    `SELECT ls.*, u.display as author_display
     FROM live_stream ls
     JOIN user u ON ls.user_id = u.id
     WHERE ls.active = 1 AND ls.user_id = ?
     ORDER BY ls.started_at DESC LIMIT 1`
  ).bind(userId).first<any>();
  if (!stream) return c.json({ stream: null });

  const livekitToken = await createLiveKitToken(c.env.LIVEKIT_API_KEY, c.env.LIVEKIT_API_SECRET, `host_${userId}`, stream.room_name, true);
  return c.json({ stream: { ...stream, livekitToken, wsUrl: c.env.LIVEKIT_WS_URL } });
});

// Get stream details (+ generate viewer token)
app.get('/api/live/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const stream = await c.env.DB.prepare(
    `SELECT ls.*, u.display as author_display, u.stripe_account_id, u.stripe_onboarded, u.stripe_enabled, u.stripe_country
     FROM live_stream ls
     JOIN user u ON ls.user_id = u.id
     WHERE ls.id = ?`
  ).bind(id).first<any>();
  if (!stream) return c.json({ error: 'Stream not found' }, 404);

  const userId = c.get('userId');
  const isHost = Number(stream.user_id) === Number(userId);

  const authorCanReceiveGifts = !!(stream.stripe_account_id && stream.stripe_onboarded && stream.stripe_enabled !== 0 && !BLOCKED_GIFT_COUNTRIES.includes(stream.stripe_country));

  let viewerToken: string | null = null;
  if (isHost) {
    viewerToken = await createLiveKitToken(c.env.LIVEKIT_API_KEY, c.env.LIVEKIT_API_SECRET, `host_${userId}`, stream.room_name, true);
  } else {
    viewerToken = await createLiveKitToken(c.env.LIVEKIT_API_KEY, c.env.LIVEKIT_API_SECRET, `viewer_${userId}`, stream.room_name, false);
  }

  return c.json({ ...stream, viewerToken, wsUrl: c.env.LIVEKIT_WS_URL, isHost, author_can_receive_gifts: authorCanReceiveGifts });
});

// Gift (tip) during a stream — Checkout Session with destination charge
app.post('/api/live/:id/gift', authMiddleware, async (c) => {
  const streamId = c.req.param('id');
  const { author_amount, platform_amount, paymentMethod: selectedMethod } = await c.req.json();
  const method = paymentMethod(selectedMethod);
  const userId = c.get('userId');
  const username = c.get('username');

  const authorGift = Math.round((author_amount || 0) * 100);
  const platformGift = Math.round((platform_amount || 0) * 100);
  const total = authorGift + platformGift;

  if (![authorGift, platformGift, total].every(Number.isSafeInteger) || authorGift < 0 || platformGift < 0 || total < 50 || (authorGift > 0 && authorGift < 100) || (platformGift > 0 && platformGift < 50)) return c.json({ error: 'Minimum author gift is $1; minimum platform gift is $0.50. Amounts must be positive.' }, 400);

  const stream = await c.env.DB.prepare('SELECT * FROM live_stream WHERE id = ? AND active = 1').bind(streamId).first<any>();
  if (!stream) return c.json({ error: 'Stream not found or not active' }, 404);

  const writer = await c.env.DB.prepare('SELECT stripe_account_id, stripe_enabled, stripe_country FROM user WHERE id = ?').bind(stream.user_id).first<any>();
  const account = await connectedSeller(c.env, writer, method);
  if (BLOCKED_GIFT_COUNTRIES.includes(account.country)) return c.json({ error: 'Gifts to authors in this region are not supported' }, 409);

  const params: Record<string, string> = {
    'payment_method_types[0]': method,
    mode: 'payment',
    'metadata[jothable_flow]': 'gift',
    'metadata[seller_account_id]': account.id,
    'metadata[payment_method]': method,
    success_url: `${c.env.APP_URL}/live/${streamId}?gift=success`,
    cancel_url: `${c.env.APP_URL}/live/${streamId}`,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][product_data][name]': `Gift for ${stream.title}`,
    'line_items[0][price_data][unit_amount]': total.toString(),
    'line_items[0][quantity]': '1',
    'metadata[stream_id]': streamId,
    'metadata[from_user_id]': userId.toString(),
    'metadata[to_user_id]': stream.user_id.toString(),
    'metadata[from_username]': username,
    'metadata[author_amount]': authorGift.toString(),
    'metadata[platform_amount]': platformGift.toString(),
    'metadata[type]': 'stream',
  };

  if (authorGift > 0) {
    params['payment_intent_data[transfer_data][destination]'] = account.id;
    params['payment_intent_data[transfer_data][amount]'] = authorGift.toString();
  }

  const session = await stripeRequest(c.env, 'checkout/sessions', params);

  if (session.error) return c.json({ error: session.error.message || 'Payment failed' }, 500);
  return c.json({ url: session.url });
});

// Gift (tip) from a collection/notes page — same destination charge logic
app.post('/api/collections/:id/gift', authMiddleware, async (c) => {
  const collectionId = c.req.param('id');
  const { author_amount, platform_amount, paymentMethod: selectedMethod } = await c.req.json();
  const method = paymentMethod(selectedMethod);
  const userId = c.get('userId');
  const username = c.get('username');

  const authorGift = Math.round((author_amount || 0) * 100);
  const platformGift = Math.round((platform_amount || 0) * 100);
  const total = authorGift + platformGift;

  if (![authorGift, platformGift, total].every(Number.isSafeInteger) || authorGift < 0 || platformGift < 0 || total < 50 || (authorGift > 0 && authorGift < 100) || (platformGift > 0 && platformGift < 50)) return c.json({ error: 'Minimum author gift is $1; minimum platform gift is $0.50. Amounts must be positive.' }, 400);

  const story = await c.env.DB.prepare('SELECT s.*, u.display as author_display FROM story s JOIN user u ON s.user_id = u.id WHERE s.id = ?').bind(collectionId).first<any>();
  if (!story) return c.json({ error: 'Collection not found' }, 404);

  const writer = await c.env.DB.prepare('SELECT stripe_account_id, stripe_enabled, stripe_country FROM user WHERE id = ?').bind(story.user_id).first<any>();
  const account = await connectedSeller(c.env, writer, method);
  if (BLOCKED_GIFT_COUNTRIES.includes(account.country)) return c.json({ error: 'Gifts to authors in this region are not supported' }, 409);

  const params: Record<string, string> = {
    'payment_method_types[0]': method,
    mode: 'payment',
    'metadata[jothable_flow]': 'gift',
    'metadata[seller_account_id]': account.id,
    'metadata[payment_method]': method,
    success_url: `${c.env.APP_URL}/fiction/collections/${collectionId}/notes?gift=success`,
    cancel_url: `${c.env.APP_URL}/fiction/collections/${collectionId}/notes`,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][product_data][name]': `Gift for ${story.title}`,
    'line_items[0][price_data][unit_amount]': total.toString(),
    'line_items[0][quantity]': '1',
    'metadata[collection_id]': collectionId,
    'metadata[from_user_id]': userId.toString(),
    'metadata[to_user_id]': story.user_id.toString(),
    'metadata[from_username]': username,
    'metadata[author_amount]': authorGift.toString(),
    'metadata[platform_amount]': platformGift.toString(),
    'metadata[type]': 'collection',
  };

  if (authorGift > 0) {
    params['payment_intent_data[transfer_data][destination]'] = account.id;
    params['payment_intent_data[transfer_data][amount]'] = authorGift.toString();
  }

  const session = await stripeRequest(c.env, 'checkout/sessions', params);

  if (session.error) return c.json({ error: session.error.message || 'Payment failed' }, 500);
  return c.json({ url: session.url });
});

import {studio,authorEvent,reviewCopy} from './studio';
app.post('/api/reading-signal',async c=>{
 const {note,event}=await c.req.json();
 const end=event==='end'?1:0;
 await c.env.DB.prepare("INSERT INTO author_reads SELECT id,date('now'),?,? FROM writing WHERE id=? AND live=1 ON CONFLICT(note,day) DO UPDATE SET starts=starts+excluded.starts,ends=ends+excluded.ends").bind(1-end,end,Number(note)).run();
 return c.json({ok:true});
});
app.post('/api/studio',authMiddleware,c=>studio(c));
app.post('/api/review-copy',c=>reviewCopy(c));
// Shared Stripe webhook for gift and collection unlock confirmations
async function handleCheckoutWebhook(c: any) {
  const event = await verifyPaymentEvent(await c.req.text(), c.req.header('stripe-signature'), c.env.STRIPE_CHECKOUT_WEBHOOK_SECRET);
  if(event.data.object.metadata?.jothable_flow==='author')return authorEvent(c,event);
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
    const metadata = event.data.object.metadata || {};
    const unlock = metadata.jothable_flow === 'unlock' || (!metadata.jothable_flow && metadata.story_id && ['PERM_UNLOCK', 'TIME_LIMITED'].includes(metadata.unlock_type));
    const gift = metadata.jothable_flow === 'gift' || (!metadata.jothable_flow && ['stream', 'collection'].includes(metadata.type) && metadata.from_user_id);
    if (unlock || gift) {
      const result = await fulfillCheckout(c.env, event.data.object.id, unlock ? 'unlock' : 'gift');
      if (result.status === 'confirmed' && result.newGift && result.streamId) {
        const stub = c.env.LIVE_ROOM.get(c.env.LIVE_ROOM.idFromName(String(result.streamId)));
        c.executionCtx.waitUntil(stub.fetch(new Request(`http://dummy/gift?${new URLSearchParams({ from: result.fromUsername, amount: String(result.authorAmount) })}`, { method: 'POST' })).catch(() => {}));
      }
    }
  }
  return c.json({ received: true });
}
// One Stripe destination handles gifts and both collection unlock types.
app.post('/api/stripe/checkout-webhook', (c) => handleCheckoutWebhook(c));

// WebSocket endpoint for Durable Object chat
app.get('/api/live/:id/ws', async (c) => {
  const streamId = c.req.param('id');
  const role = c.req.query('role');
  if(c.req.header('Origin')!==new URL(c.req.url).origin)return c.json({error:'Invalid origin'},403);
  const u=await sessionUser(c);
  if(!u || !role || !['host','viewer'].includes(role))return c.json({error:'Unauthorized'},401);
  if(role==='host' && !await c.env.DB.prepare('SELECT 1 FROM live_stream WHERE id=? AND user_id=?').bind(streamId,u.id).first())return c.json({error:'Forbidden'},403);
  const payload={userId:u.id,username:u.username,publicName:u.display};
  const doId = c.env.LIVE_ROOM.idFromName(streamId);
  const stub = c.env.LIVE_ROOM.get(doId);
  const url = new URL(c.req.url);
  url.searchParams.set('userId', payload.userId.toString());
  url.searchParams.set('username', payload.publicName || payload.username);
  return stub.fetch(new Request(url.toString(), c.req.raw));
});

// ═══════════════════════════════════════════
// COLLECTIONS (STORIES)
// ═══════════════════════════════════════════

app.get('/api/collections', async (c) => {
  const url = new URL(c.req.url);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
  const requestedPageSize = parseInt(url.searchParams.get('pageSize') || '10');
  const pageSize = Math.min(10, Math.max(1, Number.isFinite(requestedPageSize) ? requestedPageSize : 10));
  const title = url.searchParams.get('title') || '';
  const author = url.searchParams.get('author') || '';
  const genre = url.searchParams.get('genre') || '';
  const labels = url.searchParams.get('labels') || '';
  const twLim = parseInt(url.searchParams.get('twLim') || '0');

  let sql = `SELECT s.*, u.display as author_display,
    (SELECT COALESCE(SUM(w.word_count), 0) FROM writing w WHERE w.story_id = s.id) as total_word_count,
    (SELECT COUNT(*) FROM writing w WHERE w.story_id = s.id) as total_note_count,
    (SELECT COUNT(*) FROM story_emotion se WHERE se.story_id = s.id AND se.emotion = 'like') as total_likes
    FROM story s JOIN user u ON s.user_id = u.id WHERE s.id NOT IN (SELECT story FROM author_private)`;
  const params: any[] = [];

  if (title) { sql += ' AND s.title LIKE ?'; params.push(`%${title}%`); }
  if (author) { sql += ' AND u.display LIKE ?'; params.push(`%${author}%`); }
  if (genre) { sql += ' AND s.genre = ?'; params.push(genre); }

  sql += ' ORDER BY s.updated_at DESC LIMIT ? OFFSET ?';
  params.push(pageSize, (page - 1) * pageSize);

  const { results } = await c.env.DB.prepare(sql).bind(...params).all();
  let collections = results as any[];

  if (labels) {
    const labelArr = labels.split(',').map((l: string) => l.trim()).filter((l: any) => l);
    const filtered: any[] = [];
    for (const col of collections) {
      const { results: storyLabels } = await c.env.DB.prepare('SELECT l.name FROM story_label sl JOIN label l ON sl.label_id = l.id WHERE sl.story_id = ?').bind(col.id).all<any>();
      if (labelArr.some((l: string) => storyLabels.some((sl: any) => sl.name === l))) filtered.push(col);
    }
    collections = filtered;
  }
  if (twLim > 0) collections = collections.filter((c: any) => (c.total_word_count || 0) >= twLim);

  for (const col of collections) {
    const { results: storyLabels } = await c.env.DB.prepare('SELECT l.name FROM story_label sl JOIN label l ON sl.label_id = l.id WHERE sl.story_id = ?').bind(col.id).all();
    (col as any).labels = storyLabels;
  }

  const countResult = await c.env.DB.prepare('SELECT COUNT(*) as total FROM story').first<{ total: number }>();
  return c.json({ collections, pagination: { page, pageSize, total: countResult?.total || 0, totalPages: Math.ceil((countResult?.total || 0) / pageSize) } });
});

app.get('/api/collections/author/:display', async (c) => {
  const display = c.req.param('display');
  const user = await c.env.DB.prepare('SELECT id FROM user WHERE display = ?').bind(display).first<{ id: number }>();
  if (!user) return c.json({ error: 'Author not found' }, 404);
  const { results } = await c.env.DB.prepare('SELECT s.*, u.display as author_display FROM story s JOIN user u ON s.user_id = u.id WHERE s.user_id = ? AND s.id NOT IN (SELECT story FROM author_private) ORDER BY s.updated_at DESC').bind(user.id).all();
  return c.json(results);
});

app.get('/api/authors/:display', async (c) => {
  const display = c.req.param('display');
  const author = await c.env.DB.prepare(
    'SELECT id, display, username, introduction, contact, contact_on, twitter_username, reddit_username, substack_username FROM user WHERE display = ?'
  ).bind(display).first<any>();
  if (!author) return c.json({ error: 'Author not found' }, 404);

  const { results: collections } = await c.env.DB.prepare(
    `SELECT s.id, s.title, s.description, s.genre, s.updated_at,
      (SELECT COUNT(*) FROM writing w WHERE w.story_id = s.id AND w.live = 1) as published_note_count,
      (SELECT COALESCE(SUM(w.word_count), 0) FROM writing w WHERE w.story_id = s.id AND w.live = 1) as published_word_count
     FROM story s WHERE s.user_id = ? AND s.id NOT IN (SELECT story FROM author_private) ORDER BY s.updated_at DESC`
  ).bind(author.id).all();

  const { results: browsedNotes } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.story_id, w.word_count, w.created_at, w.updated_at, s.title as story_title, MAX(wv.updated) as viewed_at
     FROM writing_view wv
     JOIN writing w ON wv.writing_id = w.id
     JOIN story s ON w.story_id = s.id
     WHERE wv.finger = ? AND s.user_id = ? AND w.live = 1
     GROUP BY w.id
     ORDER BY viewed_at DESC LIMIT 50`
  ).bind(author.id.toString(), author.id).all();

  return c.json({
    author: {
      ...author,
      contact: author.contact_on ? (author.contact || '') : null,
    },
    collections,
    browsedNotes,
  });
});

app.get('/api/collections/:id', optionalAuth, async (c) => {
  const id = c.req.param('id');
  const story = await c.env.DB.prepare('SELECT s.*, u.display as author_display, u.username as author_username FROM story s JOIN user u ON s.user_id = u.id WHERE s.id = ?').bind(id).first<any>();
  if (!story) return c.json({ error: 'Not found' }, 404);

  const userId = c.get('userId');
  if(Number(userId)!==Number(story.user_id)&&await c.env.DB.prepare('SELECT 1 FROM author_private WHERE story=?').bind(id).first())return c.json({error:'Not found'},404);
  // Draft enforcement: only author sees non-live chapters
  let chaptersQuery = 'SELECT id, title, created_at, updated_at, word_count, live, free FROM writing WHERE story_id = ?';
  const chaptersParams: any[] = [id];
  if (!userId || userId !== story.user_id) {
    chaptersQuery += ' AND live = 1';
  }
  chaptersQuery += ' ORDER BY created_at';
  const { results: chapters } = await c.env.DB.prepare(chaptersQuery).bind(...chaptersParams).all();
  const { results: labels } = await c.env.DB.prepare('SELECT l.name FROM story_label sl JOIN label l ON sl.label_id = l.id WHERE sl.story_id = ?').bind(id).all();
  const likeCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM story_emotion WHERE story_id = ? AND emotion = "like"').bind(id).first<{ cnt: number }>();

  // Check if author has Stripe Connect account (for C2)
  const authorUser = await c.env.DB.prepare('SELECT stripe_account_id, stripe_country, stripe_onboarded, stripe_enabled FROM user WHERE id = ?').bind(story.user_id).first<{ stripe_account_id: string | null; stripe_country: string | null; stripe_onboarded: number | null; stripe_enabled: number | null; arbitrum_wallet: string | null; crypto_okay: number | null }>();

  // Get pricing
  const pricing = await c.env.DB.prepare('SELECT rental_price, perm_price FROM story WHERE id = ?').bind(id).first<{ rental_price: number; perm_price: number }>();

  const authorCanReceiveGifts = !!(authorUser?.stripe_account_id && authorUser?.stripe_onboarded && authorUser?.stripe_enabled !== 0 && !BLOCKED_GIFT_COUNTRIES.includes(authorUser?.stripe_country || ''));

  const stripeSaleOkay = !!(authorUser?.stripe_account_id && authorUser?.stripe_onboarded && authorUser?.stripe_enabled !== 0);
  const readerAccess = userId ? await c.env.DB.prepare("SELECT id FROM story_unlock WHERE user_id = ? AND story_id = ? AND active = 1 AND (unlock_type = 'PERM_UNLOCK' OR julianday(expires_at) > julianday('now'))").bind(userId, id).first() : null;
  return c.json({ ...story, chapters, labels, reader_has_access: !!readerAccess, likeCount: likeCount?.cnt || 0, author_stripe_connected: stripeSaleOkay, author_sale_enabled: stripeSaleOkay, author_can_receive_gifts: authorCanReceiveGifts, rental_price: pricing?.rental_price || 5, perm_price: pricing?.perm_price || 8, sellable_count: story.sellable_count || 0 });
});

app.get('/api/collections/:id/notes', optionalAuth, async (c) => {
  const id = c.req.param('id');
  const url = new URL(c.req.url);
  const page = parseInt(url.searchParams.get('page') || '1');
  const pageSize = parseInt(url.searchParams.get('pageSize') || '20');
  const userId = c.get('userId');

  // Check if user is the author
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(id).first<{ user_id: number }>();
  const isAuthor = userId && story && story.user_id === userId;

  let sql = 'SELECT w.id, w.title, w.created_at, w.updated_at, w.word_count, w.live, w.free, \
    (SELECT COUNT(*) FROM writing_view WHERE writing_id = w.id) as view_count, \
    (SELECT COUNT(*) FROM writing_emotion WHERE writing_id = w.id AND emotion = \'like\') as like_count \
    FROM writing w WHERE w.story_id = ?';
  const params: any[] = [id];
  if (!isAuthor) {
    sql += ' AND live = 1';
  }
  sql += ' ORDER BY created_at LIMIT ? OFFSET ?';
  params.push(pageSize, (page - 1) * pageSize);

  const { results } = await c.env.DB.prepare(sql).bind(...params).all();
  const count = await c.env.DB.prepare('SELECT COUNT(*) as total FROM writing WHERE story_id = ?').bind(id).first<{ total: number }>();
  return c.json({ notes: results, pagination: { page, pageSize, total: count?.total || 0, totalPages: Math.ceil((count?.total || 0) / pageSize) } });
});

// Get collection pricing
app.get('/api/collections/:id/pricing', optionalAuth, async (c) => {
  const id = c.req.param('id');
  const pricing = await c.env.DB.prepare('SELECT rental_price, perm_price FROM story WHERE id = ?').bind(id).first<{ rental_price: number; perm_price: number }>();
  return c.json({ rental_price: pricing?.rental_price || 5, perm_price: pricing?.perm_price || 8 });
});

// Set collection pricing (author only) — once per 24 hours, resets at UTC 00:00
app.put('/api/collections/:id/pricing', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const { rental_price, perm_price } = await c.req.json();
  const userId = c.get('userId');
  const story = await c.env.DB.prepare('SELECT user_id, pricing_updated_at FROM story WHERE id = ?').bind(id).first<{ user_id: number; pricing_updated_at: string | null }>();
  if (!story) return c.json({ error: 'Not found' }, 404);
  if (story.user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  if (!Number.isFinite(Number(rental_price)) || Number(rental_price) < 5 || !Number.isFinite(Number(perm_price)) || Number(perm_price) < 8 || Math.abs(Number(rental_price)*100-Math.round(Number(rental_price)*100)) > 0.000001 || Math.abs(Number(perm_price)*100-Math.round(Number(perm_price)*100)) > 0.000001) {
    return c.json({ error: 'Minimum pricing is $5 for a 1-year rental and $8 for permanent access.' }, 400);
  }

  // Check 24-hour cooldown — resets at UTC 00:00
  // If pricing was already changed today (UTC), block until next UTC midnight
  if (story.pricing_updated_at) {
    const lastUpdate = new Date(story.pricing_updated_at);
    const now = new Date();
    const lastUpdateUtcDay = Date.UTC(lastUpdate.getUTCFullYear(), lastUpdate.getUTCMonth(), lastUpdate.getUTCDate());
    const nowUtcDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (lastUpdateUtcDay === nowUtcDay) {
      const utcMidnightNext = new Date(nowUtcDay + 24 * 60 * 60 * 1000);
      const hoursLeft = Math.ceil((utcMidnightNext.getTime() - now.getTime()) / (1000 * 60 * 60));
      return c.json({ error: `You can only change pricing once per day. Try again in ${hoursLeft} hour(s) (at 00:00 UTC).` }, 429);
    }
  }

  await c.env.DB.prepare("UPDATE story SET rental_price = ?, perm_price = ?, pricing_updated_at = datetime('now') WHERE id = ?").bind(Number(rental_price), Number(perm_price), id).run();
  return c.json({ message: 'Pricing updated' });
});

// Mark current published chapters as sellable (author only)
app.post('/api/collections/:id/mark-sellable', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const userId = c.get('userId');
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(id).first<{ user_id: number }>();
  if (!story) return c.json({ error: 'Not found' }, 404);
  if (story.user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  const payout = await c.env.DB.prepare('SELECT stripe_account_id, stripe_onboarded, stripe_enabled FROM user WHERE id = ?').bind(userId).first<any>();
  const stripeOkay = !!(payout?.stripe_account_id && payout?.stripe_onboarded && payout?.stripe_enabled !== 0);
  if (!stripeOkay) return c.json({ error: 'Connect Stripe before marking a collection for sale.' }, 409);

  // Count all published (live=1) chapters in this collection
  const result = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing WHERE story_id = ? AND live = 1').bind(id).first<{ cnt: number }>();
  const sellableCount = result?.cnt || 0;

  await c.env.DB.prepare('UPDATE story SET sellable_count = ? WHERE id = ?').bind(sellableCount, id).run();
  return c.json({ sellable_count: sellableCount, message: `${sellableCount} chapters marked as sellable` });
});

app.post('/api/collections', authMiddleware, async (c) => {
  const { title, description, genre, labels } = await c.req.json();
  if (!title) return c.json({ error: 'Title required' }, 400);
  const userId = c.get('userId');
  try {
    const result = await c.env.DB.prepare('INSERT INTO story (title, description, genre, user_id, rental_price, perm_price) VALUES (?, ?, ?, ?, 5, 8)').bind(title, description || '', genre || null, userId).run();
    const storyId = result.meta.last_row_id;
    if (labels) {
      const labelArr = (typeof labels === 'string' ? labels.split(',') : labels).map((l: string) => l.trim()).filter((l: string) => l);
      for (const name of labelArr) {
        await c.env.DB.prepare('INSERT OR IGNORE INTO label (name) VALUES (?)').bind(name).run();
        const label = await c.env.DB.prepare('SELECT id FROM label WHERE name = ?').bind(name).first<{ id: number }>();
        if (label) await c.env.DB.prepare('INSERT OR IGNORE INTO story_label (story_id, label_id) VALUES (?, ?)').bind(storyId, label.id).run();
      }
    }
    return c.json({ id: storyId, title, description, genre }, 201);
  } catch (e: any) {
    if (e.message?.includes('UNIQUE')) return c.json({ error: 'A collection with this title already exists' }, 409);
    throw e;
  }
});

app.put('/api/collections/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const { title, description, genre, labels } = await c.req.json();
  const userId = c.get('userId');
  if (typeof title !== 'string' || !title.trim()) return c.json({ error: 'Collection title is required.' }, 400);
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(id).first<{ user_id: number }>();
  if (!story) return c.json({ error: 'Not found' }, 404);
  if (Number(story.user_id) !== Number(userId)) return c.json({ error: 'Forbidden' }, 403);
  const normalizedGenre = typeof genre === 'string' && genre.trim() ? genre.trim() : null;
  const normalizedDescription = typeof description === 'string' ? description : '';
  await c.env.DB.prepare('UPDATE story SET title = ?, description = ?, genre = ?, updated_at = datetime("now") WHERE id = ?').bind(title.trim(), normalizedDescription, normalizedGenre, id).run();
  if (labels !== undefined) {
    await c.env.DB.prepare('DELETE FROM story_label WHERE story_id = ?').bind(id).run();
    const labelArr = (typeof labels === 'string' ? labels.split(',') : labels || []).map((l: string) => l.trim()).filter((l: string) => l);
    for (const name of labelArr) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO label (name) VALUES (?)').bind(name).run();
      const label = await c.env.DB.prepare('SELECT id FROM label WHERE name = ?').bind(name).first<{ id: number }>();
      if (label) await c.env.DB.prepare('INSERT OR IGNORE INTO story_label (story_id, label_id) VALUES (?, ?)').bind(id, label.id).run();
    }
  }
  const updated = await c.env.DB.prepare('SELECT id, title, description, genre, updated_at FROM story WHERE id = ?').bind(id).first<any>();
  return c.json({ message: 'Updated', collection: updated });
});

app.delete('/api/collections/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const userId = c.get('userId');
  const { totpCode } = await c.req.json().catch(() => ({ totpCode: undefined }));
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(id).first<{ user_id: number }>();
  if (!story) return c.json({ error: 'Not found' }, 404);
  if (story.user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  // If user has TOTP enabled, require TOTP code
  const user = await c.env.DB.prepare('SELECT totp_enabled, totp_secret FROM user WHERE id = ?').bind(userId).first<{ totp_enabled: number; totp_secret: string }>();
  if (user?.totp_enabled) {
    if (!totpCode) return c.json({ error: 'TOTP code required', totpRequired: true }, 401);
    const valid = await verifyTOTP(user.totp_secret, totpCode.trim());
    if (!valid) return c.json({ error: 'Invalid TOTP code' }, 401);
  }

  // Check if any active unlocks exist for this collection (rental or permanent)
  const activeUnlock = await c.env.DB.prepare('SELECT id FROM story_unlock WHERE story_id = ? AND active = 1 LIMIT 1').bind(id).first();
  if (activeUnlock) {
    return c.json({ error: 'Cannot delete a collection that has active purchases. Readers who rented or bought access must retain it.' }, 400);
  }

  const { results: imageObjects } = await c.env.DB.prepare('SELECT object_key, thumbnail_key FROM collection_image WHERE story_id = ?').bind(id).all<{ object_key: string; thumbnail_key: string }>();
  await c.env.DB.prepare('DELETE FROM story WHERE id = ?').bind(id).run();
  await Promise.allSettled(imageObjects.flatMap(image => [c.env.IMAGES.delete(image.object_key), c.env.IMAGES.delete(image.thumbnail_key)]));
  return c.json({ message: 'Deleted' });
});

// Toggle like/emotion on a collection
app.post('/api/collections/:id/emotion', authMiddleware, async (c) => {
  const storyId = c.req.param('id');
  const { emotion } = await c.req.json();
  const userId = c.get('userId');
  if (emotion === 'indifferent') {
    await c.env.DB.prepare('DELETE FROM story_emotion WHERE story_id = ? AND user_id = ?').bind(storyId, userId).run();
  } else {
    await c.env.DB.prepare('INSERT OR REPLACE INTO story_emotion (story_id, user_id, emotion) VALUES (?, ?, ?)').bind(storyId, userId, emotion).run();
  }
  const likeCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM story_emotion WHERE story_id = ? AND emotion = "like"').bind(storyId).first<{ cnt: number }>();
  return c.json({ likeCount: likeCount?.cnt || 0 });
});

// Check if user liked a collection
app.get('/api/collections/:id/emotion/status', authMiddleware, async (c) => {
  const storyId = c.req.param('id');
  const userId = c.get('userId');
  const existing = await c.env.DB.prepare('SELECT emotion FROM story_emotion WHERE story_id = ? AND user_id = ?').bind(storyId, userId).first<{ emotion: string }>();
  return c.json({ liked: existing?.emotion === 'like' });
});

// ═══════════════════════════════════════════
// NOTE EMOTION (per-chapter likes)
// ═══════════════════════════════════════════

app.post('/api/notes/:id/emotion', authMiddleware, async (c) => {
  const noteId = c.req.param('id');
  const { emotion } = await c.req.json();
  const userId = c.get('userId');
  if (emotion === 'indifferent') {
    await c.env.DB.prepare('DELETE FROM writing_emotion WHERE writing_id = ? AND user_id = ?').bind(noteId, userId).run();
  } else {
    await c.env.DB.prepare('INSERT OR REPLACE INTO writing_emotion (writing_id, user_id, emotion) VALUES (?, ?, ?)').bind(noteId, userId, emotion).run();
  }
  const likeCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing_emotion WHERE writing_id = ? AND emotion = "like"').bind(noteId).first<{ cnt: number }>();
  return c.json({ likeCount: likeCount?.cnt || 0 });
});

app.get('/api/notes/:id/emotion/status', authMiddleware, async (c) => {
  const noteId = c.req.param('id');
  const userId = c.get('userId');
  const existing = await c.env.DB.prepare('SELECT emotion FROM writing_emotion WHERE writing_id = ? AND user_id = ?').bind(noteId, userId).first<{ emotion: string }>();
  return c.json({ liked: existing?.emotion === 'like' });
});

// ═══════════════════════════════════════════
// NOTES (WRITINGS)
// ═══════════════════════════════════════════

app.get('/api/notes', async (c) => {
  const url = new URL(c.req.url);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
  const requestedPageSize = parseInt(url.searchParams.get('pageSize') || '10');
  const pageSize = Math.min(10, Math.max(1, Number.isFinite(requestedPageSize) ? requestedPageSize : 10));
  const title = url.searchParams.get('title') || '';
  const author = url.searchParams.get('author') || '';
  const genre = url.searchParams.get('genre') || '';
  const labels = url.searchParams.get('labels') || '';
  const twLim = parseInt(url.searchParams.get('twLim') || '0');
  const freeFilter = url.searchParams.get('free') || ''; // '1'=free only, '0'=paid only, ''=both
  const minLikes = parseInt(url.searchParams.get('minLikes') || '0');
  const minViews = parseInt(url.searchParams.get('minViews') || '0');
  const sortBy = url.searchParams.get('sortBy') || '';
  const sortOrder = url.searchParams.get('sortOrder') || 'desc';

  let sql = `SELECT w.id, w.title, w.created_at, w.updated_at, w.story_id, w.word_count, w.live, w.free, s.title as story_title, s.genre, u.display as author_display,
    (SELECT COUNT(*) FROM writing_emotion we WHERE we.writing_id = w.id AND we.emotion = 'like') as noteLikeCount,
    (SELECT COUNT(*) FROM writing_view wv WHERE wv.writing_id = w.id) as view_count
    FROM writing w
    JOIN story s ON w.story_id = s.id
    JOIN user u ON s.user_id = u.id
    WHERE w.live = 1`;
  const params: any[] = [];

  if (title) { sql += ' AND w.title LIKE ?'; params.push(`%${title}%`); }
  if (author) { sql += ' AND u.display LIKE ?'; params.push(`%${author}%`); }
  if (genre) { sql += ' AND s.genre = ?'; params.push(genre); }
  if (twLim > 0) { sql += ' AND w.word_count >= ?'; params.push(twLim); }
  if (freeFilter === '1') { sql += ' AND w.free = 1'; }
  else if (freeFilter === '0') { sql += ' AND w.free = 0'; }

  if (sortBy === 'createdAt') sql += ` ORDER BY w.created_at ${sortOrder === 'asc' ? 'ASC' : 'DESC'}`;
  else if (sortBy === 'updatedAt') sql += ` ORDER BY w.updated_at ${sortOrder === 'asc' ? 'ASC' : 'DESC'}`;
  else if (sortBy === 'noteLikeCount') sql += ` ORDER BY noteLikeCount ${sortOrder === 'asc' ? 'ASC' : 'DESC'}`;
  else if (sortBy === 'view_count') sql += ` ORDER BY view_count ${sortOrder === 'asc' ? 'ASC' : 'DESC'}`;
  else sql += ' ORDER BY w.updated_at DESC';

  sql += ' LIMIT ? OFFSET ?';
  params.push(pageSize, (page - 1) * pageSize);

  const { results } = await c.env.DB.prepare(sql).bind(...params).all();

  // Apply minLikes/minViews filters in JS (since they're computed columns)
  let filtered = results as any[];
  for (const note of filtered) {
    const { results: noteLabels } = await c.env.DB.prepare('SELECT l.name FROM writing_label wl JOIN label l ON wl.label_id = l.id WHERE wl.writing_id = ?').bind(note.id).all();
    note.labels = noteLabels;
    note.noteLikeCount = note.noteLikeCount || 0;
    note.view_count = note.view_count || 0;
  }
  if (minLikes > 0) filtered = filtered.filter((n: any) => (n.noteLikeCount || 0) >= minLikes);
  if (minViews > 0) filtered = filtered.filter((n: any) => (n.view_count || 0) >= minViews);

  // Count total (without minLikes/minViews filters for simplicity, or recalculate)
  let countSql = 'SELECT COUNT(*) as total FROM writing w JOIN story s ON w.story_id = s.id JOIN user u ON s.user_id = u.id WHERE w.live = 1';
  const countParams: any[] = [];
  if (title) { countSql += ' AND w.title LIKE ?'; countParams.push(`%${title}%`); }
  if (author) { countSql += ' AND u.display LIKE ?'; countParams.push(`%${author}%`); }
  if (genre) { countSql += ' AND s.genre = ?'; countParams.push(genre); }
  if (twLim > 0) { countSql += ' AND w.word_count >= ?'; countParams.push(twLim); }
  if (freeFilter === '1') { countSql += ' AND w.free = 1'; }
  else if (freeFilter === '0') { countSql += ' AND w.free = 0'; }
  const countResult = await c.env.DB.prepare(countSql).bind(...countParams).first<{ total: number }>();
  return c.json({ notes: filtered, pagination: { page, pageSize, total: countResult?.total || 0, totalPages: Math.ceil((countResult?.total || 0) / pageSize) } });
});

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_NOTE_IMAGE_BYTES = 900 * 1024;
const MAX_THUMBNAIL_BYTES = 100 * 1024;

async function isPng(file: File, maxBytes: number): Promise<boolean> {
  if (file.size < 24 || file.size > maxBytes || file.type !== 'image/png') return false;
  const header = await file.slice(0, 24).arrayBuffer();
  const prefix = new Uint8Array(header, 0, PNG_SIGNATURE.length);
  const dimensions = new DataView(header);
  const width = dimensions.getUint32(16);
  const height = dimensions.getUint32(20);
  return PNG_SIGNATURE.every((byte, index) => prefix[index] === byte) && width > 0 && height > 0 && width * height <= 40_000_000;
}

app.get('/api/notes/:id/images', authMiddleware, async (c) => {
  const noteId = c.req.param('id');
  const note = await c.env.DB.prepare('SELECT w.id, w.story_id, s.user_id AS author_id FROM writing w JOIN story s ON s.id = w.story_id WHERE w.id = ?').bind(noteId).first<{ id: number; story_id: number; author_id: number }>();
  if (!note) return c.json({ error: 'Chapter not found.' }, 404);
  if (Number(note.author_id) !== Number(c.get('userId'))) return c.json({ error: 'Only the collection author can view these images.' }, 403);
  const { results } = await c.env.DB.prepare(`
    SELECT id, writing_id AS noteId, file_size AS bytes, created_at AS createdAt
    FROM collection_image WHERE writing_id = ? ORDER BY created_at DESC, id DESC
  `).bind(noteId).all<{ id: string; noteId: number; bytes: number; createdAt: string }>();
  return c.json({ images: results.map((image) => ({ ...image, url: `/api/images/${image.id}`, thumbnailUrl: `/api/images/${image.id}?size=thumbnail` })), limit: 25 });
});

app.post('/api/notes/:id/images', authMiddleware, async (c) => {
  const noteId = c.req.param('id');
  const userId = c.get('userId');
  const note = await c.env.DB.prepare(
    'SELECT w.id, w.title, w.story_id, w.live, s.user_id AS author_id FROM writing w JOIN story s ON s.id = w.story_id WHERE w.id = ?'
  ).bind(noteId).first<{ id: number; story_id: number; live: number; author_id: number }>();
  if (!note) return c.json({ error: 'Chapter not found.' }, 404);
  if (Number(note.author_id) !== Number(userId)) return c.json({ error: 'Only the collection author can upload images.' }, 403);
  if (note.live) return c.json({ error: 'Images can only be added while a chapter is a draft.' }, 409);

  const contentLength = Number(c.req.header('Content-Length') || 0);
  if (contentLength > 1050 * 1024) return c.json({ error: 'Image upload is larger than the allowed limit.' }, 413);
  const form = await c.req.formData();
  const image = form.get('image');
  const thumbnail = form.get('thumbnail');
  if (!(image instanceof File) || !(thumbnail instanceof File)) return c.json({ error: 'Choose a PNG image.' }, 400);
  if (!(await isPng(image, MAX_NOTE_IMAGE_BYTES))) return c.json({ error: 'Images must be PNG files no larger than 900 KB.' }, 400);
  if (!(await isPng(thumbnail, MAX_THUMBNAIL_BYTES))) return c.json({ error: 'The thumbnail could not be prepared. Please choose the image again.' }, 400);

  const id = crypto.randomUUID();
  const objectKey = `${note.story_id}/${note.id}/${id}.png`;
  const thumbnailKey = `${note.story_id}/${note.id}/${id}.thumb.png`;
  try {
    await c.env.IMAGES.put(objectKey, await image.arrayBuffer(), { httpMetadata: { contentType: 'image/png' } });
    await c.env.IMAGES.put(thumbnailKey, await thumbnail.arrayBuffer(), { httpMetadata: { contentType: 'image/png' } });
  } catch {
    await Promise.all([c.env.IMAGES.delete(objectKey), c.env.IMAGES.delete(thumbnailKey)]);
    return c.json({ error: 'Image storage is temporarily unavailable.' }, 503);
  }
  const inserted = await c.env.DB.prepare(`
    INSERT INTO collection_image (id, story_id, writing_id, object_key, thumbnail_key, file_size)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM collection_image WHERE story_id = ?) < 1500
      AND (SELECT COUNT(*) FROM collection_image WHERE writing_id = ?) < 25
  `).bind(id, note.story_id, note.id, objectKey, thumbnailKey, image.size, note.story_id, note.id).run();
  if (!inserted.success || inserted.meta.changes !== 1) {
    await Promise.all([c.env.IMAGES.delete(objectKey), c.env.IMAGES.delete(thumbnailKey)]);
    const [collectionCount, noteCount] = await Promise.all([
      c.env.DB.prepare('SELECT COUNT(*) AS count FROM collection_image WHERE story_id = ?').bind(note.story_id).first<{ count: number }>(),
      c.env.DB.prepare('SELECT COUNT(*) AS count FROM collection_image WHERE writing_id = ?').bind(note.id).first<{ count: number }>(),
    ]);
    if ((collectionCount?.count || 0) >= 1500) return c.json({ error: 'This collection has reached its 1,500 image limit.' }, 409);
    if ((noteCount?.count || 0) >= 25) return c.json({ error: 'This chapter has reached its 25 image limit.' }, 409);
    return c.json({ error: 'Image could not be saved. Please try again.' }, 500);
  }
  return c.json({ id, title: note.title, noteId: note.id, url: `/api/images/${id}`, thumbnailUrl: `/api/images/${id}?size=thumbnail`, bytes: image.size }, 201);
});

app.get('/api/collections/:id/images', authMiddleware, async (c) => {
  const storyId = c.req.param('id');
  const userId = c.get('userId');
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(storyId).first<{ user_id: number }>();
  if (!story) return c.json({ error: 'Collection not found.' }, 404);
  if (Number(story.user_id) !== Number(userId)) return c.json({ error: 'Only the collection author can manage images.' }, 403);
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const pageSize = Math.min(50, Math.max(1, Number(c.req.query('pageSize') || 50)));
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS total FROM collection_image WHERE story_id = ?').bind(storyId).first<{ total: number }>();
  const total = count?.total || 0;
  const { results } = await c.env.DB.prepare(`
    SELECT ci.id, ci.writing_id AS noteId, w.title AS chapterTitle, ci.file_size AS bytes, ci.created_at AS createdAt
    FROM collection_image ci JOIN writing w ON w.id = ci.writing_id
    WHERE ci.story_id = ? ORDER BY ci.created_at DESC, ci.id DESC LIMIT ? OFFSET ?
  `).bind(storyId, pageSize, (page - 1) * pageSize).all<{ id: string; noteId: number; chapterTitle: string; bytes: number; createdAt: string }>();
  return c.json({ images: results.map((image) => ({ ...image, url: `/api/images/${image.id}`, thumbnailUrl: `/api/images/${image.id}?size=thumbnail` })), limit: 1500, pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } });
});

app.delete('/api/collections/:storyId/images/:imageId', authMiddleware, async (c) => {
  const { storyId, imageId } = c.req.param();
  const image = await c.env.DB.prepare(
    'SELECT ci.object_key, ci.thumbnail_key, s.user_id AS author_id FROM collection_image ci JOIN story s ON s.id = ci.story_id WHERE ci.id = ? AND ci.story_id = ?'
  ).bind(imageId, storyId).first<{ object_key: string; thumbnail_key: string; author_id: number }>();
  if (!image) return c.json({ error: 'Image not found.' }, 404);
  if (Number(image.author_id) !== Number(c.get('userId'))) return c.json({ error: 'Only the collection author can delete images.' }, 403);
  await c.env.DB.prepare('DELETE FROM collection_image WHERE id = ?').bind(imageId).run();
  await Promise.all([c.env.IMAGES.delete(image.object_key), c.env.IMAGES.delete(image.thumbnail_key)]);
  return c.json({ deleted: true });
});

app.get('/api/images/:id', optionalAuth, async (c) => {
  const image = await c.env.DB.prepare(`
    SELECT ci.object_key, ci.thumbnail_key, w.id AS note_id, w.free, w.live, w.story_id, s.user_id AS author_id
    FROM collection_image ci JOIN writing w ON w.id = ci.writing_id JOIN story s ON s.id = ci.story_id
    WHERE ci.id = ?
  `).bind(c.req.param('id')).first<{ object_key: string; thumbnail_key: string; note_id: number; free: number; live: number; story_id: number; author_id: number }>();
  if (!image) return c.json({ error: 'Image not found.' }, 404);
  const userId = c.get('userId');
  const isAuthor = Number(userId) === Number(image.author_id);
  if (!isAuthor && !image.live) return c.json({ error: 'Image not found.' }, 404);
  if (!isAuthor && !image.free) {
    if (!userId) return c.json({ error: 'This chapter is locked.' }, 403);
    const unlocked = await c.env.DB.prepare("SELECT id FROM story_unlock WHERE user_id = ? AND story_id = ? AND active = 1 AND (unlock_type = 'PERM_UNLOCK' OR expires_at > datetime('now'))").bind(userId, image.story_id).first();
    if (!unlocked) return c.json({ error: 'This chapter is locked.' }, 403);
  }
  const key = c.req.query('size') === 'thumbnail' ? image.thumbnail_key : image.object_key;
  const object = await c.env.IMAGES.get(key);
  if (!object) return c.json({ error: 'Image not found.' }, 404);
  return c.body(object.body, 200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(object.size),
  });
});

app.get('/api/notes/:id', optionalAuth, async (c) => {
  const id = c.req.param('id');
  const note = await c.env.DB.prepare('SELECT w.*, s.title as story_title, s.user_id as story_user_id, u.display as author_display FROM writing w JOIN story s ON w.story_id = s.id JOIN user u ON s.user_id = u.id WHERE w.id = ?').bind(id).first<any>();
  if (!note) return c.json({ error: 'Not found' }, 404);

  const userId = c.get('userId');
  // Allow if: note is free, user is the author, or user has unlocked the story
  const isAuthor = Number(note.story_user_id) === Number(userId);
  if (!note.live && !isAuthor) return c.json({ error: 'Not found' }, 404);
  if (!note.free && !isAuthor) {
    if (!userId) return c.json({ error: 'This content is locked. Purchase to read.' }, 403);
    const unlock = await c.env.DB.prepare("SELECT id FROM story_unlock WHERE user_id = ? AND story_id = ? AND active = 1 AND (unlock_type = 'PERM_UNLOCK' OR expires_at > datetime('now'))").bind(userId, note.story_id).first();
    if (!unlock) return c.json({ error: 'This content is locked. Purchase to read.' }, 403);
  }

  const likeCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM story_emotion WHERE story_id = ? AND emotion = "like"').bind(note.story_id).first<{ cnt: number }>();
  const noteLikeCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing_emotion WHERE writing_id = ? AND emotion = "like"').bind(id).first<{ cnt: number }>();
  const viewCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing_view WHERE writing_id = ?').bind(id).first<{ cnt: number }>();
  const { results: noteLabels } = await c.env.DB.prepare('SELECT l.name FROM writing_label wl JOIN label l ON wl.label_id = l.id WHERE wl.writing_id = ?').bind(id).all();

  return c.json({ ...note, likeCount: likeCount?.cnt || 0, noteLikeCount: noteLikeCount?.cnt || 0, viewCount: viewCount?.cnt || 0, labels: noteLabels });
});

app.post('/api/notes', authMiddleware, async (c) => {
  const { storyId, title, text, labels } = await c.req.json();
  if (!storyId || !title) return c.json({ error: 'storyId and title required' }, 400);
  const userId = c.get('userId');
  const story = await c.env.DB.prepare('SELECT user_id FROM story WHERE id = ?').bind(storyId).first<{ user_id: number }>();
  if (!story) return c.json({ error: 'Story not found' }, 404);
  if (story.user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  const wc = wordCount(text || '');
  const result = await c.env.DB.prepare('INSERT INTO writing (title, text, story_id, word_count) VALUES (?, ?, ?, ?)').bind(title, text || '', storyId, wc).run();
  const noteId = result.meta.last_row_id;

  if (labels) {
    const labelArr = (typeof labels === 'string' ? labels.split(',') : labels).map((l: string) => l.trim()).filter((l: string) => l);
    for (const name of labelArr) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO label (name) VALUES (?)').bind(name).run();
      const label = await c.env.DB.prepare('SELECT id FROM label WHERE name = ?').bind(name).first<{ id: number }>();
      if (label) await c.env.DB.prepare('INSERT OR IGNORE INTO writing_label (writing_id, label_id) VALUES (?, ?)').bind(noteId, label.id).run();
    }
  }

  return c.json({ id: noteId, title, word_count: wc }, 201);
});

app.put('/api/notes/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const { title, text, labels, live } = await c.req.json();
  const userId = c.get('userId');
  const note = await c.env.DB.prepare('SELECT w.*, s.user_id as story_user_id FROM writing w JOIN story s ON w.story_id = s.id WHERE w.id = ?').bind(id).first<any>();
  if (!note) return c.json({ error: 'Not found' }, 404);
  if (note.story_user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  // Published chapters cannot be edited
  if (note.live === 1 && (text !== undefined || title !== undefined)) {
    return c.json({ error: 'Published chapters cannot be edited. Create a new chapter instead.' }, 400);
  }

  const wc = text !== undefined ? wordCount(text) : note.word_count;
  await c.env.DB.prepare('UPDATE writing SET title = COALESCE(?, title), text = COALESCE(?, text), word_count = ?, live = COALESCE(?, live), updated_at = datetime("now") WHERE id = ?').bind(title, text, wc, live, id).run();

  if (labels !== undefined) {
    await c.env.DB.prepare('DELETE FROM writing_label WHERE writing_id = ?').bind(id).run();
    const labelArr = (typeof labels === 'string' ? labels.split(',') : labels || []).map((l: string) => l.trim()).filter((l: string) => l);
    for (const name of labelArr) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO label (name) VALUES (?)').bind(name).run();
      const label = await c.env.DB.prepare('SELECT id FROM label WHERE name = ?').bind(name).first<{ id: number }>();
      if (label) await c.env.DB.prepare('INSERT OR IGNORE INTO writing_label (writing_id, label_id) VALUES (?, ?)').bind(id, label.id).run();
    }
  }
  return c.json({ message: 'Updated' });
});

app.patch('/api/notes/:id/autosave', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const { text, title, labels } = await c.req.json();
  const userId = c.get('userId');
  const note = await c.env.DB.prepare('SELECT w.*, s.user_id as story_user_id FROM writing w JOIN story s ON w.story_id = s.id WHERE w.id = ?').bind(id).first<any>();
  if (!note) return c.json({ error: 'Not found' }, 404);
  if (note.story_user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  // Published chapters cannot be edited via autosave
  if (note.live === 1) {
    return c.json({ error: 'Published chapters cannot be edited. Create a new chapter instead.' }, 400);
  }

  const wc = text !== undefined ? wordCount(text) : note.word_count;
  await c.env.DB.prepare("INSERT INTO author_versions SELECT ?,?,id,title,text,'Autosave',? FROM writing WHERE id=? AND text<>? AND EXISTS(SELECT 1 FROM author_plans WHERE owner=? AND until_ms>?) AND NOT EXISTS(SELECT 1 FROM author_versions WHERE note=? AND stamp>?)").bind(crypto.randomUUID(),userId,Date.now(),id,text||'',userId,Date.now(),id,Date.now()-900000).run();
  await c.env.DB.prepare('UPDATE writing SET text = COALESCE(?, text), title = COALESCE(?, title), word_count = ?, updated_at = datetime("now") WHERE id = ?').bind(text, title, wc, id).run();
  await c.env.DB.prepare('INSERT OR REPLACE INTO writing_autosave (writing_id, user_id, text, title, updated_at) VALUES (?, ?, ?, ?, datetime("now"))').bind(id, userId, text || '', title || '').run();

  return c.json({ message: 'Auto-saved', wordCount: wc, updatedAt: new Date().toISOString() });
});

app.delete('/api/notes/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const userId = c.get('userId');
  const note = await c.env.DB.prepare('SELECT w.*, s.user_id as story_user_id FROM writing w JOIN story s ON w.story_id = s.id WHERE w.id = ?').bind(id).first<any>();
  if (!note) return c.json({ error: 'Not found' }, 404);
  if (note.story_user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  // Published chapters cannot be deleted
  if (note.live === 1) {
    return c.json({ error: 'Published chapters cannot be deleted. They are permanent once published.' }, 400);
  }

  // Check if the parent story has any permanent unlocks
  const permUnlock = await c.env.DB.prepare('SELECT id FROM story_unlock WHERE story_id = ? AND unlock_type = ? AND active = 1 LIMIT 1').bind(note.story_id, 'PERM_UNLOCK').first();
  if (permUnlock) {
    return c.json({ error: 'Cannot delete chapters from a collection that has been permanently purchased.' }, 400);
  }

  const { results: imageObjects } = await c.env.DB.prepare('SELECT object_key, thumbnail_key FROM collection_image WHERE writing_id = ?').bind(id).all<{ object_key: string; thumbnail_key: string }>();
  await c.env.DB.prepare('DELETE FROM writing WHERE id = ?').bind(id).run();
  await Promise.allSettled(imageObjects.flatMap(image => [c.env.IMAGES.delete(image.object_key), c.env.IMAGES.delete(image.thumbnail_key)]));
  return c.json({ message: 'Deleted' });
});

// ═══════════════════════════════════════════
// PUBLIC PROFILE
// ═══════════════════════════════════════════

app.get('/api/public/profile/:display', async (c) => {
  const display = c.req.param('display');
  const user = await c.env.DB.prepare('SELECT id, display, introduction, contact, contact_on FROM user WHERE display = ?').bind(display).first<any>();
  if (!user) return c.json({ error: 'User not found' }, 404);

  // Only show contact if user has made it public
  return c.json({
    display: user.display,
    introduction: user.introduction || '',
    contact: user.contact_on ? (user.contact || '') : null,
  });
});

// ═══════════════════════════════════════════
// VIEWS
// ═══════════════════════════════════════════

app.post('/api/notes/:id/view', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const userId = c.get('userId');

  const chapter = await c.env.DB.prepare(`
    SELECT w.id, w.story_id, w.live, w.free, s.user_id AS author_id
    FROM writing w JOIN story s ON s.id = w.story_id
    WHERE w.id = ?
  `).bind(id).first<{ id: number; story_id: number; live: number; free: number; author_id: number }>();
  if (!chapter || !chapter.live) return c.json({ error: 'Chapter not found' }, 404);

  if (Number(chapter.author_id) !== Number(userId) && !chapter.free) {
    const unlock = await c.env.DB.prepare(`
      SELECT id FROM story_unlock
      WHERE user_id = ? AND story_id = ? AND active = 1
        AND (unlock_type = 'PERM_UNLOCK' OR expires_at > datetime('now'))
    `).bind(userId, chapter.story_id).first();
    if (!unlock) return c.json({ error: 'This chapter is locked.' }, 403);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO writing_view (writing_id, finger) VALUES (?, ?)').bind(id, userId.toString()),
    c.env.DB.prepare(`
      INSERT INTO reader_chapter_read_count
        (user_id, writing_id, totalPerChapterCountRead, first_read_at, last_read_at)
      VALUES (?, ?, 1, datetime('now'), datetime('now'))
      ON CONFLICT(user_id, writing_id) DO UPDATE SET
        totalPerChapterCountRead = totalPerChapterCountRead + 1,
        last_read_at = datetime('now')
    `).bind(userId, id),
  ]);
  const count = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing_view WHERE writing_id = ?').bind(id).first<{ cnt: number }>();
  const personalCount = await c.env.DB.prepare(`
    SELECT totalPerChapterCountRead
    FROM reader_chapter_read_count
    WHERE user_id = ? AND writing_id = ?
  `).bind(userId, id).first<{ totalPerChapterCountRead: number }>();
  return c.json({ viewCount: count?.cnt || 0, totalPerChapterCountRead: personalCount?.totalPerChapterCountRead || 0 });
});

// ═══════════════════════════════════════════
// READER SHELF + PUBLIC BOOKMARKS
// ═══════════════════════════════════════════

app.get('/api/fav', authMiddleware, async (c) => {
  const userId = c.get('userId');
  type CollectionRow = {
    id: number;
    title: string;
    description: string;
    genre: string | null;
    totalReadCount: number;
    lastReadAt: string;
  };
  type ChapterRow = {
    id: number;
    collection_id: number;
    title: string;
    totalReadCount: number;
    lastReadAt: string;
  };
  type FavouriteChapter = { id: number; title: string; totalReadCount: number };
  const { results: collections } = await c.env.DB.prepare(`
    SELECT s.id, s.title, s.description, s.genre,
      SUM(rc.totalPerChapterCountRead) AS totalReadCount,
      MAX(rc.last_read_at) AS lastReadAt
    FROM reader_chapter_read_count rc
    JOIN writing w ON w.id = rc.writing_id
    JOIN story s ON s.id = w.story_id
    WHERE rc.user_id = ? AND w.live = 1
    GROUP BY s.id
    HAVING SUM(rc.totalPerChapterCountRead) >= 3
    ORDER BY totalReadCount DESC, lastReadAt DESC, s.id ASC
    LIMIT 10
  `).bind(userId).all<CollectionRow>();

  if (!collections.length) return c.json({ collections: [] });

  const collectionIds = collections.map(collection => Number(collection.id));
  const placeholders = collectionIds.map(() => '?').join(', ');
  const { results: chapters } = await c.env.DB.prepare(`
    SELECT writing_id AS id, story_id AS collection_id, title,
      totalPerChapterCountRead AS totalReadCount, last_read_at AS lastReadAt
    FROM (
      SELECT w.id AS writing_id, w.story_id, w.title,
        rc.totalPerChapterCountRead, rc.last_read_at,
        ROW_NUMBER() OVER (
          PARTITION BY w.story_id
          ORDER BY rc.totalPerChapterCountRead DESC, rc.last_read_at DESC, w.id ASC
        ) AS chapter_rank
      FROM reader_chapter_read_count rc
      JOIN writing w ON w.id = rc.writing_id
      WHERE rc.user_id = ? AND w.live = 1 AND w.story_id IN (${placeholders})
    )
    WHERE chapter_rank <= 3
    ORDER BY collection_id, chapter_rank
  `).bind(userId, ...collectionIds).all<ChapterRow>();

  const chaptersByCollection = new Map<number, FavouriteChapter[]>();
  for (const chapter of chapters) {
    const collectionId = Number(chapter.collection_id);
    const group = chaptersByCollection.get(collectionId) || [];
    group.push({ id: chapter.id, title: chapter.title, totalReadCount: chapter.totalReadCount });
    chaptersByCollection.set(collectionId, group);
  }

  return c.json({
    collections: collections.map(collection => ({
      ...collection,
      totalReadCount: Number(collection.totalReadCount) || 0,
      chapters: chaptersByCollection.get(Number(collection.id)) || [],
    })),
  });
});

app.get('/api/bookmarks', optionalAuth, async (c) => {
  type BookmarkRow = {
    id: number;
    chapter_id: number;
    excerpt: string;
    reflection: string;
    created_at: string;
    chapter_title: string;
    collection_id: number;
    collection_title: string;
    author_display: string;
  };
  const mine = c.req.query('mine') === '1';
  const userId = c.get('userId');
  if (mine && !userId) return c.json({ error: 'Sign in to see your bookmarks.' }, 401);

  const requestedPage = Number.parseInt(c.req.query('page') || '1', 10);
  const requestedPageSize = Number.parseInt(c.req.query('pageSize') || '20', 10);
  const page = Number.isFinite(requestedPage) ? Math.max(1, requestedPage) : 1;
  const pageSize = Number.isFinite(requestedPageSize) ? Math.min(30, Math.max(1, requestedPageSize)) : 20;
  const where = mine ? 'WHERE w.live = 1 AND b.user_id = ?' : 'WHERE w.live = 1';
  const params = mine ? [userId] : [];

  const total = await c.env.DB.prepare(`
    SELECT COUNT(*) AS total
    FROM reader_bookmark b
    JOIN writing w ON w.id = b.writing_id
    ${where}
  `).bind(...params).first<{ total: number }>();

  const { results } = await c.env.DB.prepare(`
    SELECT b.id, b.writing_id AS chapter_id, b.excerpt, b.reflection, b.created_at,
      w.title AS chapter_title, s.id AS collection_id, s.title AS collection_title,
      u.display AS author_display
    FROM reader_bookmark b
    JOIN writing w ON w.id = b.writing_id
    JOIN story s ON s.id = w.story_id
    JOIN user u ON u.id = s.user_id
    ${where}
    ORDER BY b.created_at DESC, b.id DESC
    LIMIT ? OFFSET ?
  `).bind(...params, pageSize, (page - 1) * pageSize).all<BookmarkRow>();

  return c.json({
    bookmarks: results,
    pagination: {
      page,
      pageSize,
      total: total?.total || 0,
      totalPages: Math.ceil((total?.total || 0) / pageSize),
    },
  });
});

app.post('/api/bookmarks', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const writingId = Number(body.writingId);
  const excerpt = typeof body.excerpt === 'string' ? body.excerpt.replace(/\s+/gu, ' ').trim() : '';
  const reflection = typeof body.reflection === 'string' ? body.reflection.trim() : '';
  if (!Number.isSafeInteger(writingId) || writingId < 1) return c.json({ error: 'Choose a valid chapter.' }, 400);
  if (!excerpt || Array.from(excerpt).length > 280) return c.json({ error: 'Select a passage up to 280 characters.' }, 400);
  if (!reflection || Array.from(reflection).length > 600) return c.json({ error: 'Add a reflection of up to 600 characters.' }, 400);

  const userId = c.get('userId');
  const chapter = await c.env.DB.prepare(`
    SELECT w.id, w.story_id, w.live, w.free, s.user_id AS author_id
    FROM writing w JOIN story s ON s.id = w.story_id
    WHERE w.id = ?
  `).bind(writingId).first<{ id: number; story_id: number; live: number; free: number; author_id: number }>();
  if (!chapter || !chapter.live) return c.json({ error: 'Chapter not found.' }, 404);

  if (Number(chapter.author_id) !== Number(userId) && !chapter.free) {
    const unlock = await c.env.DB.prepare(`
      SELECT id FROM story_unlock
      WHERE user_id = ? AND story_id = ? AND active = 1
        AND (unlock_type = 'PERM_UNLOCK' OR expires_at > datetime('now'))
    `).bind(userId, chapter.story_id).first();
    if (!unlock) return c.json({ error: 'You need access to this chapter before bookmarking it.' }, 403);
  }

  const result = await c.env.DB.prepare(`
    INSERT INTO reader_bookmark (user_id, writing_id, excerpt, reflection)
    VALUES (?, ?, ?, ?)
  `).bind(userId, writingId, excerpt, reflection).run();
  return c.json({ id: result.meta.last_row_id }, 201);
});

app.delete('/api/bookmarks/:id', authMiddleware, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: 'Bookmark not found.' }, 404);
  const result = await c.env.DB.prepare(
    'DELETE FROM reader_bookmark WHERE id = ? AND user_id = ?'
  ).bind(id, c.get('userId')).run();
  if (!result.meta.changes) return c.json({ error: 'Bookmark not found.' }, 404);
  return c.json({ success: true });
});

// ═══════════════════════════════════════════
// PURCHASE / UNLOCK
// ═══════════════════════════════════════════

app.post('/api/crypto/quotes', authMiddleware, async (c) => {
  if (!cryptoConfigured(c.env)) return c.json({ error: 'Crypto checkout is not configured yet.' }, 503);
  const splitContract = cryptoSplitContract(c.env)!;
  const quoteSignerKey = cryptoQuotePrivateKey(c.env)!;
  const { storyId, unlockType, tokenSymbol } = await c.req.json<{ storyId: number | string; unlockType: string; tokenSymbol: string }>();
  const userId = c.get('userId');
  const requestedSymbol = String(tokenSymbol || '').toUpperCase();
  const symbol = requestedSymbol === 'USDT0' ? 'USDT' : requestedSymbol;
  const token = cryptoTokenAddress(c.env, symbol);
  if (!token) return c.json({ error: 'Choose USDC, USDT0, or DAI.' }, 400);
  const type = unlockType === 'PERM_UNLOCK' ? 'PERM_UNLOCK' : 'TIME_LIMITED';
  const splitId = type === 'PERM_UNLOCK' ? 1 : 0;

  const story = await c.env.DB.prepare(
    'SELECT s.id, s.title, s.user_id, s.rental_price, s.perm_price, s.sellable_count, u.arbitrum_wallet, u.crypto_okay FROM story s JOIN user u ON u.id = s.user_id WHERE s.id = ?'
  ).bind(storyId).first<any>();
  if (!story) return c.json({ error: 'Story not found' }, 404);
  if (story.user_id === userId) return c.json({ error: 'You cannot buy your own collection.' }, 400);
  if ((story.sellable_count || 0) < 1) return c.json({ error: 'This collection is not for sale.' }, 409);
  if (!story.crypto_okay || !story.arbitrum_wallet || !EVM_ADDRESS.test(story.arbitrum_wallet)) return c.json({ error: 'This writer does not accept crypto payments.' }, 409);

  const fiatPrice = type === 'PERM_UNLOCK' ? Math.max(8, Number(story.perm_price || 8)) : Math.max(5, Number(story.rental_price || 5));
  const cryptoUsd = fiatPrice * (type === 'PERM_UNLOCK' ? 0.5 : 0.7);
  const usdAmountE6 = BigInt(Math.round(cryptoUsd * 1_000_000));
  const now = Math.floor(Date.now() / 1000);
  const deadline = now + 15 * 60;
  const nonce = BigInt(now) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
  const rawOrder = crypto.getRandomValues(new Uint8Array(32));
  const orderId = `0x${Array.from(rawOrder, b => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
  const itemId = bytes32Ref(`fiction-hall:story:${story.id}`);
  const readerRef = bytes32Ref(`fiction-hall:user:${userId}`);
  const client = cryptoClient(c.env);
  const tokenDecimals = await client.readContract({ address: token, abi: CRYPTO_ABI, functionName: 'decimals' });
  const scanBlock = await client.getBlockNumber();
  const decimals = Number(tokenDecimals);
  const tokenAmount = decimals >= 6 ? usdAmountE6 * 10n ** BigInt(decimals - 6) : usdAmountE6 / 10n ** BigInt(6 - decimals);
  const platformBps = splitId === 0 ? 1500 : 2000;
  const purchase = { orderId, itemId, readerRef, writer: story.arbitrum_wallet as `0x${string}`, token, tokenAmount, deadline, nonce };
  const account = privateKeyToAccount(quoteSignerKey);
  const signature = await account.signTypedData({
    domain: { name: 'Fiction Hall Crypto Checkout', version: '1', chainId: arbitrum.id, verifyingContract: splitContract },
    types: { Purchase: [
      { name: 'orderId', type: 'bytes32' }, { name: 'itemId', type: 'bytes32' }, { name: 'readerRef', type: 'bytes32' },
      { name: 'writer', type: 'address' }, { name: 'token', type: 'address' }, { name: 'tokenAmount', type: 'uint256' },
      { name: 'splitId', type: 'uint8' }, { name: 'platformBps', type: 'uint16' }, { name: 'deadline', type: 'uint64' }, { name: 'nonce', type: 'uint256' },
    ] },
    primaryType: 'Purchase',
    message: { ...purchase, splitId, platformBps },
  });
  const approveData = encodeFunctionData({ abi: CRYPTO_ABI, functionName: 'approve', args: [splitContract, tokenAmount] });
  const payData = encodeFunctionData({ abi: CRYPTO_ABI, functionName: splitId === 0 ? 'splitA' : 'splitB', args: [purchase, signature] });
  const quoteId = orderId.slice(2);
  await c.env.DB.prepare(
    'INSERT INTO crypto_purchase_quote (id, order_id, item_id, reader_ref, user_id, story_id, writer_id, writer_wallet, token_symbol, token_address, unlock_type, split_id, usd_amount_e6, token_amount, token_decimals, deadline, nonce, signature, scan_block) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(quoteId, orderId, itemId, readerRef, userId, story.id, story.user_id, story.arbitrum_wallet, symbol, token, type, splitId, usdAmountE6.toString(), tokenAmount.toString(), Number(tokenDecimals), deadline, nonce.toString(), signature, scanBlock.toString()).run();
  return c.json({
    quoteId, title: story.title, tokenSymbol: symbol === 'USDT' ? 'USDT0' : symbol, cryptoUsd: cryptoUsd.toFixed(2), tokenAmount: tokenAmount.toString(), tokenDecimals: Number(tokenDecimals), expiresAt: deadline,
    checkoutUrl: `${c.env.APP_URL}/fiction/crypto-pay/${quoteId}`,
    approveUri: `ethereum:${token}@${arbitrum.id}?data=${approveData}`,
    payUri: `ethereum:${splitContract}@${arbitrum.id}?data=${payData}`,
  });
});

app.get('/api/crypto/quotes/:id/status', authMiddleware, async (c) => {
  if (!cryptoConfigured(c.env)) return c.json({ error: 'Crypto checkout is not configured.' }, 503);
  const splitContract = cryptoSplitContract(c.env)!;
  const quote = await c.env.DB.prepare('SELECT * FROM crypto_purchase_quote WHERE id = ? AND user_id = ?').bind(c.req.param('id'), c.get('userId')).first<any>();
  if (!quote) return c.json({ error: 'Crypto checkout not found.' }, 404);
  try {
    const result = await detectPayment(c.env.DB, cryptoClient(c.env), splitContract, quote);
    return c.json(result);
  } catch (error: any) {
    console.error('Crypto payment status check failed:', error?.message || error);
    return c.json({ error: 'Payment status is temporarily unavailable.' }, 503);
  }
});

app.get('/api/crypto/quotes/:id', authMiddleware, async (c) => {
  if (!cryptoConfigured(c.env)) return c.json({ error: 'Crypto checkout is not configured.' }, 503);
  const splitContract = cryptoSplitContract(c.env)!;
  const quote = await c.env.DB.prepare('SELECT q.*, s.title FROM crypto_purchase_quote q JOIN story s ON s.id = q.story_id WHERE q.id = ? AND q.user_id = ?').bind(c.req.param('id'), c.get('userId')).first<any>();
  if (!quote) return c.json({ error: 'Crypto checkout not found.' }, 404);
  const purchase = { orderId: quote.order_id, itemId: quote.item_id, readerRef: quote.reader_ref, writer: quote.writer_wallet, token: quote.token_address, tokenAmount: BigInt(quote.token_amount), deadline: Number(quote.deadline), nonce: BigInt(quote.nonce) };
  const approveData = encodeFunctionData({ abi: CRYPTO_ABI, functionName: 'approve', args: [splitContract, BigInt(quote.token_amount)] });
  const payData = encodeFunctionData({ abi: CRYPTO_ABI, functionName: Number(quote.split_id) === 0 ? 'splitA' : 'splitB', args: [purchase, quote.signature] });
  return c.json({ ...quote, tokenSymbol: quote.token_symbol === 'USDT' ? 'USDT0' : quote.token_symbol, approveUri: `ethereum:${quote.token_address}@${arbitrum.id}?data=${approveData}`, payUri: `ethereum:${splitContract}@${arbitrum.id}?data=${payData}` });
});

app.post('/api/crypto/quotes/:id/confirm', authMiddleware, async (c) => {
  if (!cryptoConfigured(c.env)) return c.json({ error: 'Crypto checkout is not configured.' }, 503);
  const splitContract = cryptoSplitContract(c.env)!;
  const { txHash } = await c.req.json<{ txHash?: string }>();
  if (!txHash || !TX_HASH.test(txHash)) return c.json({ error: 'Enter a valid Arbitrum transaction hash.' }, 400);
  const quote = await c.env.DB.prepare('SELECT * FROM crypto_purchase_quote WHERE id = ? AND user_id = ?').bind(c.req.param('id'), c.get('userId')).first<any>();
  if (!quote) return c.json({ error: 'Crypto checkout not found.' }, 404);
  if (quote.status === 'confirmed') return c.json({ confirmed: true, storyId: quote.story_id });
  const receipt = await cryptoClient(c.env).getTransactionReceipt({ hash: txHash as `0x${string}` });
  if (receipt.status !== 'success' || receipt.to?.toLowerCase() !== splitContract.toLowerCase()) return c.json({ error: 'The transaction is not a successful Jothable payment.' }, 409);
  const paymentLog = receipt.logs.find(log => matchesPayment(quote, log, splitContract));
  if (!paymentLog) return c.json({ error: 'This transaction does not match the checkout quote.' }, 409);
  const block = await cryptoClient(c.env).getBlock({ blockNumber: receipt.blockNumber });
  await settleCrypto(c.env.DB, quote, txHash, Number(block.timestamp), receipt.blockNumber, paymentLog);
  return c.json({ confirmed: true, storyId: quote.story_id });
});

app.post('/api/purchase/unlock', authMiddleware, async (c) => {
  const { storyId, unlockType, paymentMethod: selectedMethod } = await c.req.json();
  const method = paymentMethod(selectedMethod);
  if (!['PERM_UNLOCK', 'TIME_LIMITED'].includes(unlockType)) return c.json({ error: 'Choose temporary or permanent access.' }, 400);
  const userId = c.get('userId');

  const story = await c.env.DB.prepare('SELECT s.*, u.display as author_display FROM story s JOIN user u ON s.user_id = u.id WHERE s.id = ?').bind(storyId).first<any>();
  if (!story) return c.json({ error: 'Story not found' }, 404);
  if (story.user_id === userId) return c.json({ error: 'You cannot buy your own collection' }, 400);
  if ((story.sellable_count || 0) < 1) return c.json({ error: 'This collection is not for sale' }, 409);

  // Use collection's pricing
  const rentalPrice = Math.max(5, Number(story.rental_price || 5));
  const permPrice = Math.max(8, Number(story.perm_price || 8));
  const price = unlockType === 'PERM_UNLOCK' ? permPrice : rentalPrice;
  if (!Number.isFinite(price) || !Number.isSafeInteger(Math.round(price * 100))) return c.json({ error: 'Collection pricing is invalid.' }, 409);
  if (method === 'crypto' && price > 10000) return c.json({ error: 'Stripe USDC payments are limited to $10,000 per transaction. Please pay by card.' }, 400);
  const platformCut = unlockType === 'PERM_UNLOCK' ? price * 0.10 : price * 0.05;

  // Build Stripe Checkout Session params
  const params: Record<string, string> = {
    'payment_method_types[0]': method, mode: 'payment',
    success_url: `${c.env.APP_URL}/fiction/collections/${storyId}/notes?unlocked=true&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${c.env.APP_URL}/fiction/collections/${storyId}/notes`,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][product_data][name]': `${unlockType === 'PERM_UNLOCK' ? 'Permanent' : '1-Year'} Access: ${story.title}`,
    'line_items[0][price_data][unit_amount]': Math.round(price * 100).toString(),
    'line_items[0][quantity]': '1',
    'metadata[jothable_flow]': 'unlock',
    'metadata[payment_method]': method,
    'metadata[story_id]': storyId.toString(),
    'metadata[user_id]': userId.toString(),
    'metadata[unlock_type]': unlockType,
  };

  // If the story's author has a Stripe Connect account, auto-split payment via destination charge
  const author = await c.env.DB.prepare('SELECT stripe_account_id, stripe_onboarded, stripe_enabled FROM user WHERE id = ?').bind(story.user_id).first<{ stripe_account_id: string | null; stripe_onboarded: number | null; stripe_enabled: number | null }>();
  const account = await connectedSeller(c.env, author, method);
  params['metadata[seller_account_id]'] = account.id;
  params['payment_intent_data[transfer_data][destination]'] = author.stripe_account_id;
  params['payment_intent_data[application_fee_amount]'] = Math.round(platformCut * 100).toString();
  params['payment_intent_data[on_behalf_of]'] = author.stripe_account_id;

  const session = await stripeRequest(c.env, 'checkout/sessions', params);

  if (session.error) {
    return c.json({ error: session.error.message || 'Stripe checkout failed' }, 500);
  }

  return c.json({ url: session.url });
});

// Stripe is the source of truth; a redirect URL alone never grants access.
app.post('/api/purchase/confirm', authMiddleware, async (c) => {
  const { sessionId, storyId } = await c.req.json();
  const id = Number(storyId);
  if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: 'Invalid collection.' }, 400);
  c.header('Cache-Control', 'no-store');
  return c.json(await fulfillCheckout(c.env, sessionId, 'unlock', c.get('userId'), id));
});


// ═══════════════════════════════════════════
// POLLING (replaces WebSocket)
// ═══════════════════════════════════════════

app.get('/api/poll/:writingId', authMiddleware, async (c) => {
  const writingId = c.req.param('writingId');
  const ownsDraft=await c.env.DB.prepare('SELECT 1 FROM writing w JOIN story s ON s.id=w.story_id WHERE w.id=? AND s.user_id=?').bind(writingId,c.get('userId')).first();
  if(!ownsDraft)return c.json({error:'Not found'},404);
  const autosave = await c.env.DB.prepare('SELECT text, title, updated_at FROM writing_autosave WHERE writing_id = ?').bind(writingId).first<{ text: string; title: string; updated_at: string }>();
  const watching = await c.env.DB.prepare('SELECT COUNT(DISTINCT user_id) as cnt FROM writing_autosave WHERE writing_id = ? AND updated_at > datetime("now", "-30 seconds")').bind(writingId).first<{ cnt: number }>();
  const views = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing_view WHERE writing_id = ?').bind(writingId).first<{ cnt: number }>();

  return c.json({
    autosave: autosave ? { text: autosave.text, title: autosave.title, updatedAt: autosave.updated_at } : null,
    watchingCount: watching?.cnt || 0,
    viewCount: views?.cnt || 0,
    serverTime: new Date().toISOString(),
  });
});

// ═══════════════════════════════════════════
// SECURITY QUESTIONS (forgot password)
// ═══════════════════════════════════════════

app.post('/api/auth/questions/by-username', async (c) => {
  const { username } = await c.req.json();
  if (!username) return c.json({ error: 'Username required' }, 400);
  const user = await c.env.DB.prepare('SELECT id, totp_enabled FROM user WHERE username = ?').bind(username).first<{ id: number; totp_enabled: number }>();
  if (!user) return c.json({ error: 'User not found' }, 404);
  const { results } = await c.env.DB.prepare('SELECT s.question_id, q.question FROM security s JOIN question q ON s.question_id = q.id WHERE s.user_id = ?').bind(user.id).all();
  // Return both formats: array for backward compat, plus totpEnabled flag
  return c.json({ questions: results, totpEnabled: !!user.totp_enabled, length: results.length });
});

// Verify TOTP by username (for unauthenticated forgot password flow)
app.post('/api/auth/totp/verify-by-username', async (c) => {
  const { username, code } = await c.req.json();
  if (!username || !code) return c.json({ error: 'Username and code required' }, 400);
  const user = await c.env.DB.prepare('SELECT id, totp_secret, totp_enabled FROM user WHERE username = ?').bind(username).first<{ id: number; totp_secret: string; totp_enabled: number }>();
  if (!user) return c.json({ error: 'User not found' }, 404);
  if (!user.totp_enabled || !user.totp_secret) return c.json({ error: 'TOTP not enabled for this user' }, 400);
  const valid = await verifyTOTP(user.totp_secret, code.trim());
  if (!valid) return c.json({ error: 'Invalid TOTP code' }, 401);
  return c.json(await resetGrant(c.env,user.id));
});

// Verify TOTP for collection deletion (authenticated)
app.post('/api/auth/totp/verify-for-action', authMiddleware, async (c) => {
  const { code } = await c.req.json();
  if (!code) return c.json({ error: 'Code required' }, 400);
  const userId = c.get('userId');
  const user = await c.env.DB.prepare('SELECT totp_secret, totp_enabled FROM user WHERE id = ?').bind(userId).first<{ totp_secret: string; totp_enabled: number }>();
  if (!user?.totp_enabled || !user?.totp_secret) return c.json({ error: 'TOTP not enabled' }, 400);
  const valid = await verifyTOTP(user.totp_secret, code.trim());
  if (!valid) return c.json({ error: 'Invalid TOTP code' }, 401);
  return c.json({ verified: true });
});

// ═══════════════════════════════════════════
// SHORT-LIVED TOKEN & LAST VIEW
// ═══════════════════════════════════════════

app.post('/api/fiction/last-view', authMiddleware, async (c) => {
  const { noteId } = await c.req.json();
  const userId = c.get('userId');
  const parsedNoteId = Number(noteId);
  if (isNaN(parsedNoteId)) return c.json({ error: 'Invalid note ID' }, 400);

  const user = await c.env.DB.prepare('SELECT last_view_fiction FROM user WHERE id = ?').bind(userId).first<{ last_view_fiction: string }>();
  let ids: number[] = [];
  if (user?.last_view_fiction) {
    ids = user.last_view_fiction.split(',').map(Number).filter(id => !isNaN(id) && id !== parsedNoteId);
  }
  ids.push(parsedNoteId);
  if (ids.length > 100) ids.shift();

  await c.env.DB.prepare('UPDATE user SET last_view_fiction = ? WHERE id = ?').bind(ids.join(','), userId).run();
  return c.json({ lastViewFiction: ids.join(',') });
});

app.get('/api/fiction/author-col-count', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const result = await c.env.DB.prepare('SELECT COUNT(*) as c FROM story WHERE user_id = ?').bind(userId).first<{ c: number }>();
  return c.json({ c: result?.c || 0 });
});

// ═══════════════════════════════════════════
// TOGGLE NOTE FREE/PAID STATUS
// ═══════════════════════════════════════════

app.post('/api/fiction/collections/:collectionId/toggleState/:noteId', authMiddleware, async (c) => {
  const collectionId = c.req.param('collectionId');
  const noteId = c.req.param('noteId');
  const userId = c.get('userId');
  const note = await c.env.DB.prepare('SELECT w.*, s.user_id as story_user_id FROM writing w JOIN story s ON w.story_id = s.id WHERE w.id = ?').bind(noteId).first<any>();
  if (!note) return c.json({ error: 'Not found' }, 404);
  if (note.story_user_id !== userId) return c.json({ error: 'Forbidden' }, 403);

  // Published chapters cannot be toggled
  if (note.live === 1) {
    return c.json({ error: 'Cannot change free/premium status of a published chapter.' }, 400);
  }

  // Count total chapters in this collection
  const totalCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing WHERE story_id = ?').bind(collectionId).first<{ cnt: number }>();
  const totalChaps = totalCount?.cnt || 0;

  // If setting to premium
  if (note.free) {
    if (totalChaps < 4) {
      return c.json({ error: `Collection has only ${totalChaps} chapters. Need at least 4 chapters before any can be premium.` }, 400);
    }
    // Premium cap = total - 3
    const premiumCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM writing WHERE story_id = ? AND free = 0').bind(collectionId).first<{ cnt: number }>();
    const maxPremium = totalChaps - 3;
    if ((premiumCount?.cnt || 0) >= maxPremium) {
      return c.json({ error: `Maximum ${maxPremium} premium chapters allowed (${totalChaps} total - 3 free). Set another chapter to free first.` }, 400);
    }
  }

  const newFree = note.free ? 0 : 1;
  await c.env.DB.prepare('UPDATE writing SET free = ? WHERE id = ?').bind(newFree, noteId).run();
  return c.json({ free: !!newFree });
});

// ═══════════════════════════════════════════
// SERVER-SIDE RENDERED PAGES (works without JS)
// ═══════════════════════════════════════════

function layoutPage(title: string, bodyHtml: string) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Jothable</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Source+Serif+4:ital,wght@0,400;0,500;0,600;1,400&display=swap');
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #e7e1d5; color: #17130d; line-height: 1.7; padding: clamp(20px, 5vw, 56px) 16px; -webkit-font-smoothing: antialiased; }
    .container { max-width: 900px; margin: 0 auto; }
    .card { background: #fffdf8; border: 1px solid #cfc6b5; border-radius: 20px; padding: clamp(24px, 5vw, 56px); box-shadow: 0 8px 32px rgba(33, 25, 14, .1); }
    h1, h2 { font-family: 'Source Serif 4', Georgia, serif; color: #17130d; letter-spacing: -.035em; }
    h1 { font-size: clamp(2rem, 5vw, 3.5rem); line-height: 1; margin-bottom: 10px; }
    h2 { font-size: 1.55rem; margin: 36px 0 14px; padding-top: 18px; border-top: 1px solid #cfc6b5; }
    h3 { font-size: .92rem; color: #9a4b08; margin: 18px 0 6px; }
    p { margin-bottom: 14px; color: #4d4437; font-size: .95rem; }
    ul { margin: 8px 0 18px 24px; color: #4d4437; }
    li { margin-bottom: 7px; font-size: .95rem; }
    a { color: #9a4b08; text-decoration: none; }
    a:hover { color: #713506; text-decoration: underline; }
    .nav-links { margin-top: 28px; padding-top: 18px; border-top: 1px solid #cfc6b5; font-size: 14px; }
    .nav-links a { color: #9a4b08; text-decoration: none; margin-right: 14px; }
    @media (prefers-color-scheme: dark) { body { background: #0b1220; color: #f9fafb; } .card { background: #111827; border-color: #475569; } h1, h2 { color: #f9fafb; } h2, .nav-links { border-color: #475569; } p, ul, li { color: #e5e7eb; } h3, a, .nav-links a { color: #fbbf24; } }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      ${bodyHtml}
      <div class="nav-links">
        <a href="/">Home</a>
        <a href="/fiction">Fiction</a>
        <a href="/terms">Terms</a>
        <a href="/privacy">Privacy</a>
      </div>
    </div>
  </div>
</body>
</html>`;
}

app.get('/terms', (c) => c.html(SPA_HTML));

app.get('/privacy', (c) => {
  c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  c.header('Pragma', 'no-cache');
  c.header('Expires', '0');
  c.header('CDN-Cache-Control', 'no-cache');
  c.header('Surrogate-Control', 'no-cache');
  return c.html(layoutPage('Privacy Policy', `
    <h1>Privacy policy</h1>
    <p><strong>Effective: May 21, 2025</strong></p>
    <p>We at Nocative, LLC (together with our affiliates, "Nocative", "we", "our" or "us") respect your privacy and are committed to keeping secure any information we obtain from or about you. This Privacy Policy describes our practices with respect to Personal Data that collected when you use our website, applications, and services (collectively, "Services").</p>

    <h2>1. Personal Data we collect</h2>
    <p><strong>Personal Data You Provide:</strong></p>
    <p><strong>Account Information:</strong> When you created an account with us, we do not collect information like email, phone number, home address about you. Users must be 16 or older, per the Children's Online Privacy Protection Act (COPPA). We do not knowingly collect data from users under 16. If we learn a user is under 16, we will delete their data.</p>
    <p><strong>Communication Information:</strong> If you contact us (e.g., via email or social media), we collect your name, contact information, and message contents ("Communication Information").</p>
    <p><strong>Personal Data from Services:</strong></p>
    <p><strong>Usage Data:</strong> We collect information about your interactions, including content viewed, features used, time zone, country, access times, user agent, device type, and connection details.</p>
    <p><strong>Cookies and Similar Technologies:</strong> We use cookies to operate Services, maintain preferences (even without an account), and improve experience. You can manage cookie preferences via browser settings.</p>

    <h2>2. How we use Personal Data</h2>
    <p>We use Personal Data to:</p>
    <ul>
      <li>Provide, analyze, and maintain Services (e.g., respond to inquiries).</li>
      <li>Prevent fraud, illegal activity, or misuse, and protect system security.</li>
      <li>Comply with legal obligations and protect the rights, privacy, safety, or property of users, Nocative, or third parties.</li>
      <li>Aggregate or de-identify Personal Data for analytics, feature improvement, or research, ensuring it cannot re-identify you unless required by law.</li>
    </ul>

    <h2>3. Retention</h2>
    <p>We retain Personal Data only as needed to provide Services, resolve disputes, ensure safety/security, or comply with legal obligations. Retention depends on purpose, data sensitivity, risk of harm, and legal requirements.</p>

    <h2>4. Security</h2>
    <p>We implement reasonable technical, administrative, and organizational measures to protect Personal Data from loss, misuse, or unauthorized access, disclosure, alteration, or destruction. However, no Internet or email transmission is fully secure. Use caution when sharing information. We are not responsible for circumvention of privacy settings or third-party website security.</p>

    <h2>5. How to contact us</h2>
    <p>Email us via the link on our website or message us on social media. For COPPA-related inquiries, contact us to review or delete data of users under 16. We value your feedback.</p>
  `));
});

// ═══════════════════════════════════════════
// PROFILE MY COLLECTIONS (user ID based)
// ═══════════════════════════════════════════

app.get('/api/profile/my-collections', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, u.display as author_display,
      (SELECT COUNT(*) FROM writing w WHERE w.story_id = s.id) as total_note_count,
      (SELECT COALESCE(SUM(w.word_count), 0) FROM writing w WHERE w.story_id = s.id) as total_word_count
     FROM story s JOIN user u ON s.user_id = u.id
     WHERE s.user_id = ?
     ORDER BY s.updated_at DESC LIMIT 100`
  ).bind(userId).all();
  return c.json({ collections: results });
});

// ═══════════════════════════════════════════
// CATCH-ALL
// ═══════════════════════════════════════════

app.all('*', (c) => {
  const url = new URL(c.req.url);
  if (url.pathname.startsWith('/api/')) return c.text('Not Found', 404);
  return c.html(SPA_HTML);
});

export { LiveRoom } from './live-room';
export default app;
