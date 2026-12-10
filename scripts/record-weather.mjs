// sentoito の天気の記録（本部の決定 2026-12-09：前の日の夜の予報で決める）
// GitHub の決まった仕組みから、前の日の 18:05・20:05・22:05 と 0:05（日本時間）に動く。決まり：
//  ・前の日の夜に、翌日の札幌の予報を取りに行く。最初に取れた値を記録し、あとからは変えない
//  ・日付が変わったあとに届いた予報は使わない（その日が始まった時点で値が決まっているように）
//  ・日付が変わるまでに一度も取れなかった日は、0時台に動いたときに平年値を記録する
//  ・記録が抜けた過去の日（仕組みが動かなかった日）も、平年値で埋める
//  ・抜けた過去の日を埋めたときは、仕組みが止まっていたしるしなので、最後に「失敗」として終わる（GitHub がメールで知らせる）
//  ・記録は公開の保管場所 sentoito-records の weather.json（本部の決定 2026-12-09）
//  ・DRY_RUN=1 のときは書かずに、書く予定の内容と、予報が取れるかだけを表示する
import fs from 'node:fs';

const FILE = 'weather.json';
const PLACE = { name: '札幌', lat: 43.06, lon: 141.35 };
// 札幌の平年値（気象庁 1991〜2020年）：月ごとの日最高気温・日最低気温の平均
const NORMALS = {
  max: [-0.4, 0.4, 4.5, 11.7, 17.9, 21.8, 25.4, 26.4, 22.8, 16.4, 8.7, 2.0],
  min: [-6.4, -6.2, -2.4, 3.4, 9.0, 13.4, 17.9, 19.1, 14.8, 8.0, 1.6, -4.0],
  source: '気象庁 札幌の平年値（1991〜2020年）',
};
const NORMAL_DAY = { code: 'cloudy', wind: 3 }; // 作り手が選んだ値：平年値には天気と風がないため
const DRY = process.env.DRY_RUN === '1';

const lerp = (a, b, t) => a + (b - a) * t;
const T0 = Date.now();
const nowMs = () => (process.env.FAKE_NOW_UTC ? Date.parse(process.env.FAKE_NOW_UTC) + (Date.now() - T0) : Date.now()); // 試すとき用
const jstNow = () => new Date(nowMs() + 9 * 3600e3); // getUTC* で日本時間として読む
const ymd = (d) => d.toISOString().slice(0, 10);

function normal(dateStr) {
  const [y, m1, d] = dateStr.split('-').map(Number), m = m1 - 1;
  const cur = Date.UTC(y, m, d), mid = Date.UTC(y, m, 15), fwd = cur >= mid, m2 = fwd ? m + 1 : m - 1;
  const t = (cur - mid) / (Date.UTC(y, m2, 15) - mid), i2 = ((m2 % 12) + 12) % 12;
  const r1 = (v) => Math.round(v * 10) / 10;
  return {
    tmax: Math.round(r1(lerp(NORMALS.max[m], NORMALS.max[i2], t))),
    tmin: Math.round(r1(lerp(NORMALS.min[m], NORMALS.min[i2], t))),
    code: NORMAL_DAY.code, wind: NORMAL_DAY.wind,
  };
}
function wmoToCode(w) {
  if (w <= 1) return 'clear'; if (w <= 3) return 'cloudy'; if (w <= 48) return 'fog';
  if (w <= 67 || (w >= 80 && w <= 82)) return 'rain'; if (w <= 77 || w === 85 || w === 86) return 'snow'; return 'storm';
}
const stamp = () => ({ fetchedAt: new Date(nowMs()).toISOString(), fetchedAtJST: jstNow().toISOString().replace('T', ' ').slice(0, 16) + ' JST' });
const normalEntry = (dateStr, why) => ({ ...normal(dateStr), kind: 'normal', source: why, place: PLACE.name, normals: NORMALS.source, ...stamp() });

async function forecast(dateStr) {
  const dv = 'temperature_2m_max,temperature_2m_min,weather_code,wind_speed_10m_max';
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${PLACE.lat}&longitude=${PLACE.lon}&start_date=${dateStr}&end_date=${dateStr}&daily=${dv}&wind_speed_unit=ms&timezone=Asia%2FTokyo`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json(), d = j.daily, wc = (d.weather_code || d.weathercode || [])[0];
  if (d.temperature_2m_max?.[0] == null || wc == null) throw new Error('値がない');
  return {
    tmax: Math.round(d.temperature_2m_max[0]), tmin: Math.round(d.temperature_2m_min[0]),
    code: wmoToCode(wc), wmo: wc, wind: Math.round(d.wind_speed_10m_max?.[0] ?? 0),
    kind: 'forecast', source: '前日夜の予報（Open-Meteo forecast API）', place: PLACE.name, lat: PLACE.lat, lon: PLACE.lon, ...stamp(),
  };
}

const log = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8') || '{}') : {};
const today = ymd(jstNow()), tomorrow = ymd(new Date(Date.parse(today + 'T00:00:00Z') + 864e5));
let changed = false;
const missed = []; // 仕組みが動かず、あとから平年値で埋めた過去の日
const put = (ds, entry, why) => { log[ds] = entry; changed = true; console.log(why, ds, entry.kind); };

// 1. 今日まででまだ記録のない日は、もう始まっているので平年値（今日も含む。0時台の分はここで書かれる）
const first = Object.keys(log).sort()[0] || today;
for (let t = Date.parse(first + 'T00:00:00Z'); ymd(new Date(t)) <= today; t += 864e5) {
  const ds = ymd(new Date(t));
  if (!log[ds]) { put(ds, normalEntry(ds, '平年値（取得できなかった日）'), '平年値を書いた'); if (ds < today) missed.push(ds); }
}

// 2. 夜（12時以降）に動いたときは、翌日の予報を取りに行く。最初に取れた値だけを記録する
if (jstNow().getUTCHours() >= 12 || DRY) {
  if (log[tomorrow]) {
    console.log('翌日の記録はもうある', tomorrow, log[tomorrow].kind);
  } else {
    let entry = null;
    for (let i = 0; i < 3 && !entry; i++) {
      try { entry = await forecast(tomorrow); }
      catch (e) { console.log('取れなかった', i + 1, e.message); if (i < 2) await new Promise((r) => setTimeout(r, 20000)); }
    }
    // 日付が変わったあとに届いた予報は使わない
    if (entry && ymd(jstNow()) >= tomorrow) { console.log('日付が変わってから届いたので使わない', tomorrow); entry = null; }
    if (entry && jstNow().getUTCHours() >= 12) put(tomorrow, entry, '前日夜の予報を書いた');
    else if (entry) console.log('[試し] 予報は取れる', JSON.stringify(entry));
  }
}

const out = JSON.stringify(Object.fromEntries(Object.keys(log).sort().map((k) => [k, log[k]])), null, 1) + '\n';
if (DRY) { console.log('[DRY_RUN] 書かずに終わる'); console.log(out.slice(-600)); }
else if (changed) { fs.writeFileSync(FILE, out); console.log('保存した'); }
// 記録が書かれなかった日があった＝仕組みが止まっていた。保存はしたうえで「失敗」として終わり、気づけるようにする
if (missed.length) { console.log('::error::記録の仕組みが動かなかった日がありました（平年値で埋めた）：' + missed.join('、')); process.exitCode = 1; }
