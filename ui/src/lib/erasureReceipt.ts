/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Erasure receipt v1: after an account's erasure, the account portal sends
 * the browser through each web app's `/forget-account#r=<receipt>`, a
 * short-lived receipt auth signed for the erased id, so the app deletes what
 * it kept for that account and for no other. A forged or stale link must
 * delete nothing: it would reset that person's pins and drop the removals
 * they still owe.
 *
 *   receipt = base64url(payload) "." base64url(signature)   (no padding)
 *   payload = {"v":1,"purpose":"pingolin.erasure_receipt","sub":<canonical id>,
 *              "aud":[...],"iat":<s>,"exp":<s>,"jti":<32 hex>}   (exactly these)
 *   signature = Ed25519, strict, over UTF-8 "pingolin.erasure_receipt.v1\n" || payload
 *
 * The vectors (__vectors__/erasure_receipt_v1.json) are shared with auth and
 * note, and a test pins their SHA-256. Nothing here logs the receipt or the
 * id.
 */
import _sodium from 'libsodium-wrappers-sumo';

export const RECEIPT_CONTEXT = 'pingolin.erasure_receipt.v1\n';
export const RECEIPT_PURPOSE = 'pingolin.erasure_receipt';
/** This app's name in a receipt's `aud`. */
export const TRACK_WEB = 'track-web';

/**
 * The receipt keys (Ed25519 public, hex), by the page's exact host, as
 * [current, previous]: each is tried. Never chosen from the receipt. While auth
 * does not sign with a host's key, nothing verifies there and the route deletes
 * nothing.
 */
export const RECEIPT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'track.pingolindev.com': ['30d1d7e73d60a9891667d74cb76713d32b835735ff9e2af08054fdd2051f1979'],
  'track.pingolin.com': ['74c9720359279bf9b271d2b0ace9428afc6b60ed961ca275d2b3227dbe37acad'],
};

export const receiptKeysFor = (host: string): readonly string[] => RECEIPT_KEYS[host] ?? [];

/**
 * The receipt keys' second halves, ML-DSA-65 public keys (hex, 1952 bytes), by the page's exact
 * host, as [current, previous]. With any for the host, a receipt needs its signature's ML-DSA
 * half (the fragment's `m`), which must verify under one of them over the same message; with
 * none, the half is ignored.
 */
export const RECEIPT_MLDSA_KEYS: Readonly<Record<string, readonly string[]>> = {
  'track.pingolindev.com': [
    '24fcdd455e36e9e0e17d993d1a60e23f914c9585945350c6e7bde4d0cce2148a7774e120faefcb3a334783b6ab21ec2ea724c1d699043b5d9d96c9ebe5db45ce0b39859c32228c23bc2e22449037cbfc974025ce3316de39ca0a5af3c2e1750c2c4b1f8177891eaa1f069610e581e7ce83844df59967c1bd0541c5eb33307d8bcbb802e8dd82d3c5e84c50769337d027d0dc0eb0ed726d0b4e20f0a238aeacf6022b3e28f272adcb657bae4a26bb78af42968487f55e1d163810790bfadf5941ab07957ee7bb3ae495e64d583bbbcb7120cab7fd6023eba4acd9bc6f5b69eda7b5eac708084a1c85e7ee2c2c2209d43e3a62ece49634b65d3b31a80e7b1513e4fced7ccb8c234beb57950355e69e9d77c6aeaa515194bcd9fada7c3bf747df79f3868f2734d4be2c2bca2abf0d2beac05fc0adb0fdcb8c6d8d9e398921cec7a7190e68d267cdbac44b66b58dce745858298fd0675aa09fe8c3e6c0493d6c8e70161e0950f836e00e4a75b88d3c8c02a37c832fa6c1fdee1b0c117ce162ee1e963e033c5c16e13c7bcc980266a4f917faf10e9eb9e5d89d8fbea0166947fffeeec16e47d514b2b9888d39b1be131278df446ce8aa9b1b681c4f248c895c881b7b45a989864ba963ef26a386a6183cae3c3af651a2844e8f226476822fa4b615558c43f0d0b3de036e22cd647e2bc5b164103c34da48f96cc13d4b67b6eea480c772ac67b77f4f3b268e6a7e7618581448dba238bdcc04c5680896178595d64bd833e95641df99a564272f7f8e058e74ef45ccb038017f105500aa74119754b7619c994197be04b0f47a0ced2e8d08aa5ce25adb027ce83c68e499acb83d33bbd4a8ad4ae8d349c88bdf453b36446eb91fb8f50e40290a16ca10db14786d128e7994276bc68b4d0c9895ae83b313907b25ec91947624aa5cbb7a412fac845b361161ff835169f31513c34e13195ea530f79822b5456acb329f147dfb459298b0e8f7d8024366d7bcd86868d34b0bc5807b5b4a6a0664d40a0f85c565d133cf0d9015064e630d7630be9ad9cbf436ba0bd870e9f337623be2672e8358465fbd04f579ef9b89d1d1dcabf95c901463bc7e1622dcd963b6a98c2fbd7c243abc247ee495f59315dc7d91a68d7e4708df371e4da281eb379a1b5f0f833f6f22e5179af8e534e95edca9c7bf032edca8be79dc202e455e632949256ecdd73893552bfb10a6d861c5f99b676f2dff88d3bdced49e0f8697a6a41d0cafe772d39a963da2628af6713dce803c0a40b4a40ccd16cedd7570d6e2ec0173896d55c081a5451e20fa351bdfe2979c2b30450280bf91d72227a493d516f7c27c816c5ed950bc807551ff63ae72f193f93f62f32c0f1d39d8d5b95b9fd289fa4fb4c014e15d92b3826ec87d29cc8db44c97861035639680095583926be5f08b48430e08390879e69c38142644e4cf32504305da01eef19115b9da4d9a71bdb9e78abea01be9d92ee6417e454d98a1f49dd95cfd1ee889fbb296fa4b2ff9fefe3967686a61c8585f147c19230b30de49052f4427b25009a9053e87fb3abb346653039b60e176fa24b906ffbf5f25e43f62bf43b314ee3d4fad8c17d602126ea65b38703eb71ddb50bbe50269d41319a6ab1b968f5614d8b1b3c5bf851e3d233577eeb636278713c182ffbb8bb00ebc4285b5fa7542d7926245a64e2beafa12fed6372ba71e0c7a9713870cba9230e418c856d7a37b122469cea8bc485acd34f5a878129357324feb5a5899ad450ab6f370e35dba28d51e94319a4cc822b6cf2f0e4ca4574e4943edd88200b74d1a7a59ab9d51e88b1cd5aeb28b023b66a8b65ee3ba62b167d710e6862a2455a7311788196c6a2f790ea6dc8b6f388de07ed06693713f4b3a4f3ef79d213761dc55a453a66abdff443ffc2e9fdccc0a2af6c432e9ed9aeda9e12e4c3318991955f620d79a55170398d89043f9ab5d3e8fb665048f15c927288c448fdf78516e5a2b00344ac43e730fb64acad736c1d0cae73857b738271834a1f3ff9bc4973c33a1a4232a5f4874b19572811225dae73ea2f152e1ac3519570987bbf89f24e9bb3fbf39d12147eb9b66127221492c4c649dd1a9c40fe3e82ad36a773c1914b53bfc9133d03b689e31b262ba6a675259c964c287cd424a51375fddd5f1b2cb5ee1e917463240a45fde2147ea7ed7e31030eb42a0682a8b23b28cac2c2516bc0da2cb065418ed811b3f3ec478f3f19ecc150782e963f7d22dbc84e92345ba86d7b756a3478322899db9a4fe1d6ebb4bb9626dec092b0624d9340a0bdec36591d634e5318d83851abb096000c2e76c903aba6f517dd989ae8703e5cec638eb9d27c817870389cae1c0f243b3d047499b98379d6bd46f57c8cbb7ee15f3ade76ad3635a63ba7e714a00e7e9413c772e835332f5de8b798218af0deeedc7dc92e61ae44ef2c647ef4eb847fab97b8c53946473853292ebb14ac079a723269a1f2fdfa69bb9ba55d201ee2d4240bdc210fceb1d99fea5224e5d07643275fe659a0b16c6520885cd0d66646f3c597fe8b32ee1fd31f4abfa40403c2aac43b2b3d7947204da6454b3f5e8be6c1d41345532502ae7197df70d72aaf1abfe0586187c900284932ac957f0ad999305c671e1ec461e8b7666efb5a30996a7171c0ca9b0f8efc9f52cefa77efd73a0e84ebdfb61fede89de60710076cac8e5d8067e8e6f42beccabed05bc8ab0e92ed33252a592434792a13da15191b21f5486793658',
  ],
  'track.pingolin.com': [
    '1084cdb5bdefb76174ffabe743030c5eca6cd5f3a424b77206bd8dc4a3e8ee949aa31c3b7daef1cb817c245b8074b0cd65419317a1c94d16920929ed9d5c6055601eb6d62606ebf45e277c728925f5b0fdb16e8db5cb37c41497788019e4ab520b7d598c6083b47856ae295a61a3e532313846e64971adc20a95c872a9e17e4e368184f8b54304a220ac3523b4eac253805cafeff8607b97cf6ac62c3e61e5a7d93a70554d087592c522dbea7cf57512a04ac0e1af6dffa03b2825a664c084b3b13bc6e11bdb8cbb907d8d058e0ba10d90d49e6ae161e886b13577b797116413cccad7a728d5dc3bf5f3e7f77043701b77cee748b191cdccbf83cf3b68c898c6193b0fc48963aa54451eb6c0a4c1038678beb19c4660a67fac9519ed28b4cd15a0034233e277237f442a69a584826b440112b1e3662318ce41758847845ee5f40cb42b50b813e4b0ce7b6e23baf342f5422d6a3b796b4d1943d858adbb6c1a52f2493955ec3fbc54a8fc3ad3586504b28f4eb700a74bb1148b213ca1637123cbca8b923b371fddadd220bd0e2f35bc7e4e965a5ad052627475973e7de7e4a75493e9658b884cea53943c4048151d8bb6d9b35577d954cd8f9a761d68cc8f809dd1f7ebe48f9e838a8f766691e46148c71976bb4c671c1f5c8971e591bfde6435923e4d1b332da5754d4fd0290b661e371ac3c945f585fda35bf60751c9837290c4ac63e8f36b93f642d7e70d5d4de72297abf209eb38e9ff5fdecdf0f6c99e6aba530c934e8ec24b1334db02c7bc61fa289f157323d006df6307edf79d6e578526f6e4d8ce093317621a18bfef54573d8b53dd97c6c8ae39f982083db2498105d4e2dae9ee885e2f983d123c17ff72aabc3b915d10d0bbade8283b39c17d6e4875a9e4953e40e73baf3ce8baf2e65ac4dca3c77d0637297557ebf310014bb9e8cb9587378597b5755da0700ac694bf7b8877a00a1994d4fb1c3f35757d1a614a5d1a9b06d24783b5f1744aa6acdd431f441602c633064c8a3e2d8db76168e5639728563c0ae647f80c8769aef84028cea44f52a1151278ef8de1aaf3f496c95a41f1c66486c0ab83f7d88313e801fe89fb64baf661b0f14476003fc4c05b5b924e023c07bc102200e3354f9547a482bedd05fb7125b497bcbe013e8dbcfa2407d086e7eaf95119ce343e6a734ca9bcc44b68f8f28df94380e802cfc33b1ed5e03a159a8b72c63b9675b7e7d3fc76ccb7a0d8ef2bb8096cb46ad5ec519a546be837aa93d20eed5ebbd09c943f56e2b05c565cabd318e3f144e0a349af3dda0e42a950fab00d84d4cb99cc062fc9800f876545d97e8ed21f97255c9e19267a54428f7fde29bc96cd7353661f011a770ddc939a252d43d4601c20262adacc269a0ecae73534a502e9197943cb22e582a1ef7c04b876efc4cf32775c619a7ab021fc8ba964ad57138325b2cf5e803a1036d078bd3a8a0805d87b82593bf7b91762f072272a6e4a1d8bd5d38adb60fa37232c3b018d6ea42316ad719fda5c7c5d47b3de3298e1f2df7714f4f09b4a9ffa412123147016a5590aeac2034c73c6050f60db8d2eb0276ae6b8d56ef004ebcc17dad3fa8435c408998b87a79e178cb968c1c898f0e613be304502d02ab2f000d2c7a6849679205245108556e365a8cd43fe679a14812a96b97fc4a4784021bc5d0f4c5a8993ab6136bf61a76d20481e15c39a1b19ba6525e51808a5ef445862afb63a57b3bc6d73867b17f3d5eb1d525897cd166276240540781b5012b78d254358c0b595459c710a88a5894ee77388cb2f3975e5ad5f4ae7db222945c3235a4bb07abc62bc76b7e9e9d496f74d85695c96cb3b190b20fa02f406aea916dd73483ae8296f9c036b9dbb4fae870944f32bfea6ae9ce37318dba8dc6147a4ce8d8466ec0a1b20badd01e851c26cebf639d102dc8dbed41e0a3800d9d2b18b0c7d87bc4d3d4b320b165e385fc69c955eddbe2e63bc015cbc25b59e27b19e3847f63e2ffd15fa2d6e9233abdeff22acf82cc17a8896e59d020913f244c224297d9cfb3bbb01e3d3a3d548bddc3f38495c8d1f58f258003161599df23ce728f8095e09ed5605751ce654d7553425e6b62c7b4f0f3c90a9824aea978c0268a333eb855311dea89d0f6a7a450c50d1cc9e9d7d636ca03c1775024f99e84896a5ffc2e5455d32305c0f2008da0f55ce2c0fc2fc49717e07111bc456b31a25bdc9f9825c2a67dd41965aada67b971a3e21ba7402f1b122ad5af863694770934520cdfa61bb0593b822065c6b40e2a06a324dab4f7e8aaf59d5f991422011c39f75cb782bfaf8daaf67bc2f711a5e0bdfad8080fa88cd0c151ec8ca51dd319b0fe78d46427ea4354ed7c5bdee9bf95a36066c370fc75670e624ce2ecdc860086482d8ab0ece05a0c6b7807405bb5bf010fd23e94b1ae89b266b812a9c6d2f82bd4ab91a217e93697854fe811da5b433e8d7c949487f6f5ec292b8376f2c2bf1c1f00a015ed11058a6ae7874526f7f29043ac4096801fe5c8ffba5878401508e5126348d04009b79b6086500bc41cd11c19a209da5ec6663da04aeb19e5d7ed92181714b98e75690498360e3368196dfbb6eb30046a3a1bed61076756bdc71345a4df5794ab118770dac4da8b3e5ee7b570cc8eda374629d15210e3e52942f07c052a13aac789abe1fc622f4bbf5ceca3022d79da347bb26fff952fffaedf7eda208334ec349ae5bf65e532fc91278b1781fd93dca88b7',
  ],
};

export const receiptMldsaKeysFor = (host: string): readonly string[] => RECEIPT_MLDSA_KEYS[host] ?? [];

/** A receipt signature's ML-DSA half, strictly: 3309 bytes as unpadded base64url. */
export const halfShaped = (half: string): boolean => /^[A-Za-z0-9_-]{4412}$/.test(half);
const MLDSA_KEY_HEX = /^[0-9a-f]{3904}$/;

const FIELDS = ['aud', 'exp', 'iat', 'jti', 'purpose', 'sub', 'v'];
const B64URL = /^[A-Za-z0-9_-]+$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JTI = /^[0-9a-f]{32}$/;
const KEY_HEX = /^[0-9a-f]{64}$/;

/** A receipt's shape, strictly: two unpadded base64url parts. */
export const receiptShaped = (receipt: string): boolean => {
  const parts = receipt.split('.');
  return parts.length === 2 && parts.every((p) => B64URL.test(p));
};

/** Accepted: the erased account's canonical id. Refused: which rule, never the receipt or the id. */
export type ReceiptCheck = { ok: true; sub: string } | { ok: false; rule: string };

/**
 * Verify `receipt` at `now` (unix seconds) for `audience`, under `keysHex`
 * (tried in turn). Every rule the route needs: the signature, v, purpose, the
 * audience, iat ≤ now+300, now ≤ exp, iat ≤ exp ≤ iat+600, a canonical sub, a
 * 32-hex jti, and no field missing or unknown.
 */
export async function verifyReceipt(
  receipt: string,
  keysHex: readonly string[],
  now: number,
  audience = TRACK_WEB,
  half: string | null = null,
  mldsaKeysHex: readonly string[] = [],
): Promise<ReceiptCheck> {
  await _sodium.ready;
  const sodium = _sodium;
  const refused = (rule: string): ReceiptCheck => ({ ok: false, rule });
  if (!receiptShaped(receipt)) return refused('format: two unpadded base64url parts');
  const [payloadPart, signaturePart] = receipt.split('.');
  let payload: Uint8Array;
  let signature: Uint8Array;
  try {
    payload = sodium.from_base64(payloadPart, sodium.base64_variants.URLSAFE_NO_PADDING);
    signature = sodium.from_base64(signaturePart, sodium.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    return refused('format: base64url');
  }
  if (signature.length !== sodium.crypto_sign_BYTES) return refused('format: a 64-byte signature');
  const signed = new Uint8Array([...new TextEncoder().encode(RECEIPT_CONTEXT), ...payload]);
  const verifies = keysHex.some((hex) => {
    if (!KEY_HEX.test(hex)) return false;
    try {
      return sodium.crypto_sign_verify_detached(signature, signed, sodium.from_hex(hex));
    } catch {
      return false;
    }
  });
  if (!verifies) return refused('signature: no key in the list');
  // With ML-DSA keys for this host, the signature's ML-DSA half over the same message too.
  if (mldsaKeysHex.length > 0) {
    if (!half) return refused('mldsa: no half');
    if (!halfShaped(half)) return refused('mldsa: format');
    let halfBytes: Uint8Array;
    try {
      halfBytes = sodium.from_base64(half, sodium.base64_variants.URLSAFE_NO_PADDING);
    } catch {
      return refused('mldsa: format');
    }
    const { mlDsaVerify } = await import('./pqSign');
    const pairs = mldsaKeysHex.some((hex) => MLDSA_KEY_HEX.test(hex) && mlDsaVerify(sodium.from_hex(hex), signed, halfBytes));
    if (!pairs) return refused('mldsa: no key in the list');
  }

  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    return refused('payload: JSON');
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return refused('payload: an object');
  const c = claims as Record<string, unknown>;
  const keys = Object.keys(c).sort();
  if (keys.length !== FIELDS.length || keys.some((k, i) => k !== FIELDS[i])) return refused('fields: exactly v, purpose, sub, aud, iat, exp, jti');
  if (c.v !== 1) return refused('v');
  if (c.purpose !== RECEIPT_PURPOSE) return refused('purpose');
  if (!Array.isArray(c.aud) || !c.aud.every((a) => typeof a === 'string') || !c.aud.includes(audience)) return refused('aud');
  const { iat, exp } = c;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return refused('times: integers');
  const [issued, expires] = [iat as number, exp as number];
  if (!(issued <= now + 300)) return refused('times: iat <= now+300');
  if (!(now <= expires)) return refused('times: now <= exp');
  if (!(issued <= expires)) return refused('times: iat <= exp');
  if (!(expires - issued <= 600)) return refused('times: exp-iat <= 600');
  if (typeof c.sub !== 'string' || !CANONICAL_UUID.test(c.sub)) return refused('sub: canonical');
  if (typeof c.jti !== 'string' || !JTI.test(c.jti)) return refused('jti: 32 hex');
  return { ok: true, sub: c.sub };
}
