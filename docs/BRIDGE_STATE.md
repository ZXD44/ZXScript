# สถานะเปิด/ปิดระบบ (Bridge State)

เอกสารสั้น ๆ ว่า "ใครถือสถานะ" และ "ใครแก้อะไรได้" ของระบบ เปิด/ปิด การเชื่อมต่อ

## หลักการ

- **`background.js` = เจ้าของสถานะจริง (owner)** — ถือ WebSocket และ flag `stopRequested` (ผู้ใช้สั่งปิดหรือยัง) ซึ่งเก็บลง `chrome.storage.session` เพื่อรอดการรีสตาร์ต service worker ของ MV3
- **`core/bridge-state.js` = แหล่งความจริงเดียวฝั่ง UI (single source of truth)** — แปลงสถานะดิบเป็น phase + ข้อความไทย และเป็นทางเดียวที่ UI เรียกคำสั่งเปิด/ปิด
- **socket ต้องมี token ของรอบนั้น**: `bridge.py` เขียน `logs/bridge.token` ใหม่ทุกครั้งที่เริ่ม แล้วปฏิเสธ handshake ที่ไม่มี token (`is_authorized`) — extension ได้ token ผ่าน native host (`action: token`) ก่อน dial เสมอ เพราะ WebSocket ไม่มี CORS หน้าเว็บทั่วไปจึงต่อเข้าพอร์ต localhost ได้ถ้าไม่มี token นี้
- **UI ทุกตัวห้ามส่ง `native_start` / `native_stop` / `kill_all` เอง** ให้เรียกผ่าน `bridge-state` เท่านั้น
  - ข้อยกเว้นเดียว: `agent.js stopLoop()` ส่ง `studio_close_owned` (ให้ native host ปิดเฉพาะ Studio ที่ระบบเปิดเอง) — เป็นวงจรของ agent ไม่ใช่การเปิด/ปิด bridge และ **ห้ามใช้ `kill_all` ในเส้นทางหยุดปกติ**

```
popup.js ─┐
ui-bar.js ─┼─► ZS.bridgeState ──► chrome.runtime.sendMessage ──► background.js ──► native host ──► bridge.py
ui-menu.js ┤   (derive / start /                              (socket + intent)
ui-modals.js┘    stop / waitForReady)
```

## Phase ทั้ง 5 (ใช้แทน boolean ดิบ)

| phase | ความหมาย | ผลต่อ UI |
| --- | --- | --- |
| `stopped` | ผู้ใช้กดปิดเอง (`status.stopped === true`) | "ปิดการเชื่อมต่ออยู่ · คลิกเพื่อเปิดใช้งาน" |
| `offline` | bridge ไม่ทำงาน / ยังไม่เคยเปิด | "ยังไม่ได้เชื่อมต่อ · ต้องเปิด start.bat" |
| `waiting-studio` | bridge ออนไลน์ แต่ยังไม่มีโปรเซส Studio | "รอเปิดโปรแกรม Studio" |
| `waiting-place` | Studio เปิดแต่ยังไม่มีแมพ/คำสั่ง | "รอเปิดแมพใน Studio" |
| `ready` | มีคำสั่งใช้งานได้ (`connected && (studio || tools > 0)`) | กด "เริ่มทำงาน" ได้ |

## API ที่ UI ใช้

| ฟังก์ชัน | ใช้ทำอะไร |
| --- | --- |
| `derive(status)` | แปลง `status` เป็น `{ phase, ready, tools, title, sub, bar, label, dot, tone, action }` |
| `start()` | เปิด bridge → `{ ok, connected, error, needModal, pid }` (`ok` = โปรเซสขึ้น ไม่ใช่ Studio พร้อม) |
| `stop({ killStudio })` | ปิด bridge → `{ ok, running, error }` โดย `ok` เป็นจริงเฉพาะเมื่อปิดได้จริง (`running` ต้องไม่ใช่ `true`) — ถ้าระบบเป็นคนเปิด Studio เองจะได้ `studio_closed: true` ด้วย |
| `reconnect()` | ต่อใหม่ทันที (ใช้ตอนกด "เริ่มทำงาน" ในแถบ) |
| `restart()` | รีสตาร์ต MCP ของ bridge ที่กำลังรัน → `{ ok, error, before, after }` (ปิดอยู่ = ล้มเหลว ไม่ใช่สำเร็จ) |
| `waitForReady({ every, timeoutMs, onProgress, isCancelled })` | poll จน `ready` หรือหมดเวลา — ใช้ร่วมกันโดย modal และ popup |
| `friendlyError(err, fallback)` | แปลง error ของ native messaging เป็นข้อความที่บอกวิธีแก้ |
| `readStatus()` | อ่านสถานะแบบ derive แล้ว |

## กฎที่สำคัญ

1. `stop()` ถือว่า **ล้มเหลว** ถ้า reply ยังบอก `running: true` (เช่นพอร์ตยังถูกยึด) — ห้ามขึ้น toast สำเร็จ
2. ตอน `stopped` ระบบจะไม่ต่อ socket เองจาก status poll (5 วิ) หรือ keepalive alarm (15 วิ) — จะต่อกลับเมื่อผู้ใช้กดเปิด/reconnect หรือตรวจพบว่ามีคนรัน `start.bat` เอง (probe ทุก ~10 วิ)
3. `native_start` ของผู้ใช้ = เจตนาเปิด → ล้าง `stopRequested` เสมอ
4. เพิ่มข้อความ/ภาษาใหม่ → แก้ที่ `TEXT` ใน `bridge-state.js` ที่เดียว
5. Native host ที่ยังไม่ลงทะเบียน (ยังไม่เคยรัน `start.bat`) ถูกแปลงเป็นข้อความ "เปิด start.bat ก่อน" และตั้ง `needModal: true` — ห้ามรายงานว่าเริ่ม/หยุดสำเร็จ
6. `start` ต้องเปิด Roblox Studio ให้เสมอ แม้ bridge จะรันอยู่แล้ว (เมื่อก่อน early-return แล้วข้ามการเปิด Studio ไปเลย) และจด marker ไว้เมื่อ **ระบบเป็นคนเปิด**
7. `stop` ปิด Studio ให้เฉพาะเมื่อมี marker จากข้อ 6 — Studio ที่ผู้ใช้เปิดเองห้ามถูกปิด และ `restart` ต้องไม่ปิด Studio (เพราะกำลังรีสตาร์ต bridge ให้ Studio ตัวนั้น)
8. marker อย่างเดียวไม่ใช่หลักฐาน: `stop` เทียบเวลาใน marker กับเวลาเริ่มของ Studio ที่รันอยู่ (`studio_watcher.should_close_studio`, หน้าต่าง ±30/180 วิ, marker เก่าเกิน 12 ชม. ถือว่าใช้ไม่ได้) — กันกรณีที่ผู้ใช้ปิด Studio เองแล้วเปิดใหม่เอง แต่ marker ยังค้างอยู่

## ที่เกี่ยวข้อง

- `zxscript-extension/background.js` — socket, `stopRequested`, native messaging
- `bridge/native_host.py` — `start_bridge()` / `stop_bridge()` ตรวจผลจริงก่อนตอบ
- `zxscript-extension/tests/test-lifecycle.js` — ทดสอบวงจรเปิด/ปิด: `node zxscript-extension/tests/test-lifecycle.js`
- `zxscript-extension/tests/test-agent-loop.js` — ทดสอบเริ่ม/หยุดระหว่าง AI ทำงาน: `node zxscript-extension/tests/test-agent-loop.js`
