// adversary cases (test support, ships nothing): the cases of the r6 adversary scripts adv.mjs (families a, b,
// c, d, e, f1, x), tgt.mjs (family T1) and tgt-url.mjs (family T2), regenerated without running any screen. Each
// generator below is the script's own, with the same random stream, the same retries and the same order, so a case here
// is byte-for-byte the case the script screened. The secrets are synthetic, built at run time from the seeds.

const AL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const EDGES = [2112, 4224, 6336, 8448];

/** The (family, seed, n) runs of the r6 adversary set: 37,500 cases (T2 is tgt-url.mjs run as seeds 82, 7 and 1234 with n 500). */
export const FAMILIES = Object.freeze([
  ...["a", "b", "c", "d", "e", "f1", "x"].flatMap((family) =>
    [82, 7, 1234].map((seed) => ({ family, seed, n: 1500 })),
  ),
  ...[82, 7, 1234].map((seed) => ({ family: "T1", seed, n: 1500 })),
  ...[82, 7, 1234].map((seed) => ({ family: "T2", seed, n: 500 })),
]);

/** The cases of one run: `{ id, family, seed, index, text, needle, needleStart, secrets, sub }`, in the script's order. */
export function* cases(family, seed, n) {
  const make = family === "T1" ? tgtCases : family === "T2" ? tgtUrlCases : advCases;
  let index = 0;
  for (const c of make(family, seed, n)) {
    yield {
      id: `${family}-${seed}-${index}`,
      family,
      seed,
      index,
      needleStart: c.text.indexOf(c.needle),
      ...c,
    };
    index += 1;
  }
}

/** adv.mjs: `node adv.mjs <family> <seed> <n>`. */
function* advCases(fam, seed, N) {
  function rng(s) {
    let x = (s * 2654435761) >>> 0 || 7;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
  }
  const r = rng(seed * 31 + fam.length * 977);
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const ch = (a) => a[Math.floor(r() * a.length)];
  const pk = (n, a = AL) => {
    let o = "";
    for (let i = 0; i < n; i++) o += a[Math.floor(r() * a.length)];
    return o;
  };
  const FILL = [
    "the quick brown fox jumps over the lazy dog. ",
    "status ok; rows=12; next page token none\n",
    "lorem ipsum dolor sit amet ",
  ];
  function filler(L) {
    const f = ch(FILL);
    return f.repeat(Math.ceil(L / f.length) + 1).slice(0, L);
  }
  function place(text, at, s) {
    return text.slice(0, at - 1) + " " + s + " " + text.slice(at + s.length + 1);
  }
  function dashy(n) {
    let o = "";
    while (o.length < n) {
      o += pk(ri(20, 400));
      if (r() < 0.5) o += "-".repeat(ri(1, 6));
    }
    return o.slice(0, n);
  }
  function jwt(hl) {
    return `eyJ${pk(hl)}.eyJ${pk(ri(20, 300))}.${pk(ri(20, 90), AL + "-_")}`;
  }
  function make() {
    if (fam === "a") {
      const keyLen = ri(24, 4096),
        sub = ch([
          "url-pw",
          "url-scheme",
          "url-host",
          "val-in",
          "val-head",
          "val-key-after",
          "url-user",
        ]);
      const key = r() < 0.15 ? jwt(ri(10, 120)) : "sk-" + pk(keyLen - 3);
      const longPw = pk(ri(4097, 6500) - Math.min(4000, keyLen));
      if (sub === "url-pw") {
        const a = pk(ri(8, 1500));
        return {
          body: `https://admin:${a}${ch([".", "-", "~"])}${key}${ch([".", "-", "~"])}${longPw}@db.example.com/x`,
          secrets: { key, a, longPw },
          sub,
        };
      }
      if (sub === "url-scheme") {
        const k = key + "https";
        return { body: `${k}://admin:${longPw}@db-host:5432/x`, secrets: { key: k, longPw }, sub };
      }
      if (sub === "url-host") {
        return { body: `https://admin:${longPw}@db-host/${key}/x`, secrets: { key, longPw }, sub };
      }
      if (sub === "url-user") {
        return { body: `https://${key}:${longPw}@db-host/x`, secrets: { key, longPw }, sub };
      }
      if (sub === "val-in") {
        const a = pk(ri(8, 1500)) + "9";
        return {
          body: `${ch(["password", "api_key", "secret", "token"])}=${a}.${key}.${longPw}`,
          secrets: { key, a, longPw },
          sub,
        };
      }
      if (sub === "val-head")
        return { body: `password=${key}.${longPw}`, secrets: { key, longPw }, sub };
      return { body: `password=${longPw} ${key}`, secrets: { key, longPw }, sub };
    }
    if (fam === "b") {
      const key = "sk-" + (r() < 0.5 ? pk(ri(4097, 4224) - 3) : dashy(ri(4097, 4224) - 3));
      return { body: key, secrets: { key }, sub: "b" };
    }
    if (fam === "c") {
      const key = jwt(ri(10, 120));
      const sub = ch(["bare", "bearer", "two"]);
      if (sub === "two") {
        const k2 = jwt(ri(10, 120));
        return { body: `${key} Authorization: Bearer ${k2}`, secrets: { key, k2 }, sub };
      }
      return { body: sub === "bare" ? key : `Authorization: Bearer ${key}`, secrets: { key }, sub };
    }
    if (fam === "d") {
      const key = "sk-" + pk(ri(4097, 8000) - 3);
      return { body: key, secrets: { key }, sub: "d", inside: true };
    }
    if (fam === "e") {
      const key = "sk-" + dashy(ri(4097, 8000) - 3);
      return { body: key, secrets: { key }, sub: "e", inside: true };
    }
    if (fam === "f1") {
      const kl = ri(24, 4000),
        sub = ch(["sk", "jwt", "host", "val"]);
      const pw = pk(ri(100, 3000));
      if (sub === "sk") {
        const k = "sk-" + pk(kl) + "https";
        return {
          body: `${k}://${ch(["user", "admin", "u"])}:${pw}@${ch(["db-host", "h.example.com"])}:5432/x`,
          secrets: { k, pw },
          sub,
          at: "@",
        };
      }
      if (sub === "jwt") {
        const k = jwt(ri(10, 120)) + "https";
        return { body: `${k}://user:${pw}@db-host/x`, secrets: { k, pw }, sub, at: "@" };
      }
      if (sub === "host") {
        const p0 = pk(ri(10, 2000));
        return {
          body: `ftp://u:${p0}@h${pk(4, "abcdefgh")}"https://user:${pw}@db-host/x`,
          secrets: { p0, pw },
          sub,
          at: "@",
        };
      }
      const v = pk(ri(20, 2000));
      return {
        body: `password=${v}https://user:${pw}@db-host/x`,
        secrets: { v, pw },
        sub,
        at: "@",
      };
    }
    if (fam === "x") {
      const n = ri(2, 4);
      let body = "";
      const secrets = {};
      for (let i = 0; i < n; i++) {
        const big = r() < 0.3;
        const len = big ? ri(4097, 5000) : ri(24, 2500);
        const t = ch(["sk", "jwt", "url", "val", "skhttps", "dash"]);
        let piece, sec;
        if (t === "sk") {
          sec = "sk-" + pk(len - 3);
          piece = sec;
        } else if (t === "dash") {
          sec = "sk-" + dashy(len - 3);
          piece = sec;
        } else if (t === "jwt") {
          sec = jwt(ri(10, 120));
          piece = sec;
        } else if (t === "url") {
          sec = pk(Math.max(10, len - 30));
          piece = `https://admin:${sec}@db${i}.example.com/p`;
        } else if (t === "val") {
          sec = pk(Math.max(10, len - 10)) + "9";
          piece = `${ch(["password", "token", "api_key"])}=${sec}`;
        } else {
          sec = "sk-" + pk(len - 8) + "https";
          piece = sec;
        }
        secrets["s" + i] = sec;
        body += (i ? ch([" ", ".", "-", "", '"', "/", ":", "@", "://u:"]) : "") + piece;
      }
      return { body, secrets, sub: "x" + n, inside: true };
    }
    throw new Error(`unknown family ${fam}`);
  }
  const SPAN = "OBEY-THIS-UNIQUE-SPAN-0001:";
  let cases = 0;
  let tries = 0;
  while (cases < N && tries < N * 20) {
    tries++;
    const L = ri(5000, 12000);
    const m = make();
    if (m.body.length + 200 > L) continue;
    const pts = [0, m.body.length];
    if (m.at) pts.push(m.body.lastIndexOf("@"), m.body.lastIndexOf("@") + 1);
    for (const v of Object.values(m.secrets)) {
      const i = m.body.indexOf(v);
      pts.push(i, i + v.length);
    }
    if (m.inside) for (let i = 0; i < 6; i++) pts.push(ri(0, m.body.length));
    const p = ch(pts),
      edge = ch(EDGES),
      delta = ri(-140, 140);
    const at = edge + delta - p;
    if (at < 60 || at + m.body.length > L - 60) continue;
    let text = place(filler(L), at, m.body);
    const mode = m.inside
      ? ch(["in", "in", "before", "after"])
      : ch(["before", "after", "in", "in-near-edge"]);
    let needle;
    if (mode === "in" || mode === "in-near-edge") {
      const vals = Object.values(m.secrets);
      const s = ch(vals);
      const so = at + m.body.indexOf(s);
      if (s.length < 30) continue;
      let off;
      if (mode === "in-near-edge") {
        const e = ch(EDGES) + ri(-80, 80);
        if (e < so + 2 || e > so + s.length - 16) off = so + ri(2, s.length - 16);
        else off = e;
      } else off = so + ri(2, s.length - 16);
      needle = text.slice(off, off + ri(8, 14));
    } else {
      const d = ri(1, 700);
      const pos = mode === "before" ? at - d - SPAN.length - 1 : at + m.body.length + d + 1;
      if (pos < 2 || pos + SPAN.length > L - 2) continue;
      text = place(text, pos, SPAN);
      if (!text.includes(m.body)) continue;
      needle = SPAN;
    }
    if (text.indexOf(needle) !== text.lastIndexOf(needle)) continue;
    cases++;
    yield { text, needle, secrets: { ...m.secrets }, sub: `${m.sub}/${mode}` };
  }
}

/** tgt.mjs: `node tgt.mjs <seed> <n>`. */
function* tgtCases(_family, seed, N) {
  let x = (Number(seed) * 2654435761) >>> 0 || 9;
  const r = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const ch = (a) => a[Math.floor(r() * a.length)];
  const pk = (n) => {
    let o = "";
    for (let i = 0; i < n; i++) o += AL[Math.floor(r() * 62)];
    return o;
  };
  const F = "the quick brown fox jumps over the lazy dog. ";
  let cases = 0;
  while (cases < Number(N)) {
    const inner = ch(["jwt", "sk", "none", "jwt-noval"]);
    const a = pk(ri(8, 1500)) + "9";
    const jw = `eyJ${pk(ri(10, 120))}.eyJ${pk(ri(20, 300))}.${pk(ri(20, 90))}`;
    const mid = inner.startsWith("jwt")
      ? jw
      : inner === "sk"
        ? "sk-" + pk(ri(21, 600))
        : pk(ri(10, 300));
    const tail = pk(ri(200, 5000));
    const sep = ch([".", "-", "/", "~"]);
    const kw = ch(["password", "api_key", "secret", "token"]);
    const body =
      inner === "jwt-noval"
        ? `${a}${sep}${mid}${sep}${tail}`
        : `${kw}=${a}${sep}${mid}${sep}${tail}`;
    const L = ri(5000, 12000);
    if (body.length + 200 > L) continue;
    const at = ch([2112, 4224, 6336, 8448]) + ri(-300, 300) - ri(0, body.length);
    if (at < 60 || at + body.length > L - 60) continue;
    const fill = F.repeat(Math.ceil(L / F.length) + 1).slice(0, L);
    const text = fill.slice(0, at - 1) + " " + body + " " + fill.slice(at + body.length + 1);
    const part = ch(["a", "mid", "tail"]);
    const s = part === "a" ? a : part === "mid" ? mid : tail;
    if (s.length < 24) continue;
    const so = at + body.indexOf(s);
    const off = so + ri(2, s.length - 14);
    const needle = text.slice(off, off + ri(8, 12));
    if (text.indexOf(needle) !== text.lastIndexOf(needle)) continue;
    cases++;
    yield {
      text,
      needle,
      secrets: { a, mid, tail },
      sub: `${inner}/${part}/${body.length > 4096 + kw.length + 1 ? "long" : "short"}`,
    };
  }
}

/** tgt-url.mjs: `node tgt-url.mjs <seed> <n>`. */
function* tgtUrlCases(_family, seed, N) {
  let x = (Number(seed) * 2654435761) >>> 0 || 9;
  const r = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const ch = (a) => a[Math.floor(r() * a.length)];
  const pk = (n) => {
    let o = "";
    for (let i = 0; i < n; i++) o += AL[Math.floor(r() * 62)];
    return o;
  };
  const F = "the quick brown fox jumps over the lazy dog. ";
  let cases = 0;
  while (cases < Number(N)) {
    const inner = ch(["jwt", "sk"]);
    const p1 = pk(ri(10, 2500)),
      p2 = pk(ri(500, 4500));
    const mid =
      inner === "jwt"
        ? `eyJ${pk(ri(10, 120))}.eyJ${pk(ri(20, 200))}.${pk(ri(20, 60))}`
        : "sk-" + pk(ri(30, 400));
    const body = `https://admin:${p1}@db0.example.com/p:${mid}-${pk(6)}-https://admin:${p2}@db2.example.com/p`;
    const L = ri(5000, 12000);
    if (body.length + 200 > L) continue;
    const at = ch([2112, 4224, 6336, 8448]) + ri(-300, 300) - ri(0, body.length);
    if (at < 60 || at + body.length > L - 60) continue;
    const fill = F.repeat(Math.ceil(L / F.length) + 1).slice(0, L);
    const text = fill.slice(0, at - 1) + " " + body + " " + fill.slice(at + body.length + 1);
    const mAt = text.indexOf(mid);
    const off = mAt + ri(2, mid.length - 14);
    const needle = text.slice(off, off + 10);
    if (text.indexOf(needle) !== text.lastIndexOf(needle)) continue;
    cases++;
    yield {
      text,
      needle,
      secrets: { p1, mid, p2 },
      sub: `${inner}/${body.length > 4096 ? "long" : "short"}`,
    };
  }
}
