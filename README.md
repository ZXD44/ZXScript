<div align="center">

# 🐉 ZXScript

**ให้ AI ในหน้าแชตที่คุณใช้อยู่ เขียนสคริปต์และสร้างเกมบน Roblox Studio ให้คุณ**
ไม่ต้องมี API Key · ไม่ต้องเขียนโค้ดเอง · ใช้ฟรี

[![License](https://img.shields.io/badge/License-GPL--3.0-5865F2?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows-2b2d31?style=flat-square)]()
[![Studio](https://img.shields.io/badge/Roblox_Studio-MCP-00A2FF?style=flat-square)]()
[![Version](https://img.shields.io/badge/version-0.0.4-57F287?style=flat-square)](version.json)

[เริ่มใช้งาน](#-เริ่มใช้งานใน-4-ขั้น) · [ทำอะไรได้บ้าง](#-ทำอะไรได้บ้าง) · [เว็บ AI ที่รองรับ](#-เว็บ-ai-ที่รองรับ) · [เจอปัญหา](#-เจอปัญหา) · [English](#english)

</div>

---

## ⚡ เริ่มใช้งานใน 4 ขั้น

| ขั้น | ทำอะไร | วิธี |
| :---: | :--- | :--- |
| **1** | เปิดระบบเชื่อมต่อ | ดับเบิลคลิก **`start.bat`** แล้วปล่อยหน้าต่างไว้ (ติดตั้ง dependency และเปิด Roblox Studio ให้อัตโนมัติ) |
| **2** | เปิด MCP ใน Studio | Studio → **Assistant AI** → `...` → **Manage MCP Servers** → ติ๊ก **Enable Studio as MCP Server** |
| **3** | โหลดส่วนขยาย | `chrome://extensions` หรือ `edge://extensions` → เปิด **Developer mode** → **Load unpacked** → เลือกโฟลเดอร์ **`zxscript-extension`** |
| **4** | สั่งงาน AI | เปิด [DeepSeek](https://chat.deepseek.com) หรือเว็บ AI อื่น → รอจุดสถานะเป็นสีเขียว → กด **▶ เริ่มทำงาน** → พิมพ์สั่งงานได้เลย |

> ปิดงานแล้วอยากปิดทุกอย่างให้เรียบร้อย: กด **หยุด** — ระบบจะปิด Studio ที่มันเปิดให้เองด้วย (Studio ที่คุณเปิดเองจะไม่ถูกปิด)

---

## 🛠 ทำอะไรได้บ้าง

| ความสามารถ | รายละเอียด |
| :--- | :--- |
| **เขียนและแก้สคริปต์** | อ่านไฟล์ แก้โค้ดยาว ๆ ค้นหาข้อความ และรัน Luau สด ๆ ใน Studio |
| **สำรวจเกม** | ไล่ดู Workspace / Explorer ตรวจ Properties ของ Instance ในแมพ |
| **เสกโมเดลและของใช้** | ค้นหาและวางโมเดล Texture Material จาก Marketplace ลงในเกม |
| **ทดสอบและดูผล** | แคปภาพหน้าจอ Studio อ่าน Output Log และสั่ง Play/Stop ได้ |

พร้อมคำสั่ง Studio ครบชุดผ่าน MCP ของ Roblox Studio (จำนวนจริงดูได้จาก `list_commands` ของแต่ละเซสชัน) และทุกการแก้ไขผูกกับ `ChangeHistoryService` — กด `Ctrl + Z` ย้อนกลับได้เสมอ

---

## 🤖 เว็บ AI ที่รองรับ

| แพลตฟอร์ม | สถานะ | หมายเหตุ |
| :--- | :---: | :--- |
| **DeepSeek** — `chat.deepseek.com` | 🌟 แนะนำ | เขียน Luau แม่น ลอจิกดี และแทบไม่ติดลิมิต |
| **Claude** — `claude.ai` | 🌟 ยอดเยี่ยม | เข้าใจโปรเจกต์ใหญ่ได้ดีมาก |
| **ChatGPT** — `chatgpt.com` | เสถียร | มีระบบกู้คืนข้อความเมื่อสตรีมค้าง |
| **Gemini · Qwen · Kimi · Z.ai · Meta AI · Arena** | ใช้งานได้ | ครบทุกคำสั่งเหมือนกัน |

---

## 🩺 เจอปัญหา

- ดับเบิลคลิก **`doctor.bat`** — ตรวจทั้งระบบ 13 จุด และซ่อมให้อัตโนมัติ
- เช็กว่าใน Studio ติ๊ก **Enable Studio as MCP Server** แล้ว
- เช็กว่าหน้าต่าง `start.bat` ยังเปิดอยู่ และจุดสถานะบนแถบไม่ได้เป็นสีแดง

รายละเอียดทั้งหมดอยู่ใน **[คู่มือการใช้งาน](docs/ZXScript_Guide.md)** และ **[สถาปัตยกรรมสถานะเปิด/ปิด](docs/BRIDGE_STATE.md)**

---

<details>
<summary><b>📁 โครงสร้างโปรเจกต์ (คลิกเพื่อเปิด)</b></summary>

```text
ZXScript/
├── bridge/               ตัวเชื่อมต่อฝั่งระบบ (Python: native host, WebSocket, MCP)
├── zxscript-extension/   ส่วนขยายเบราว์เซอร์ (Chrome / Edge)
├── docs/                 เอกสาร: คู่มือ, สถาปัตยกรรม, roadmap, changelog
├── scripts/              สคริปต์ช่วยเปิดระบบและวินิจฉัย
├── start.bat             เปิดใช้งานทั้งระบบ
├── doctor.bat            ตรวจและซ่อมระบบ 13 จุด
└── version.json          เวอร์ชันกลางของโปรเจกต์
```

</details>

<details>
<summary><b>🧪 สำหรับนักพัฒนา (เทสต์ + CI)</b></summary>

ทุกชุดทดสอบเป็น Node ล้วน ไม่ต้องติดตั้งอะไร:

```bash
node zxscript-extension/tests/test-provider-contract.js   # provider ยังส่งเมธอดที่ core เรียกครบไหม
node zxscript-extension/tests/test-lifecycle.js           # วงจรเปิด/ปิดของ popup และแถบในหน้าแชต
node zxscript-extension/tests/test-agent-loop.js          # เริ่ม/หยุดระหว่าง AI กำลังรัน
node zxscript-extension/tests/test-action-flow.js         # ลำดับการโหลดสคริปต์ + สถานะบนแถบ
node zxscript-extension/tests/test-chatgpt.js             # การอ่านข้อความของ ChatGPT
node zxscript-extension/tests/test-claude.js              # การอ่านข้อความของ Claude
node zxscript-extension/tests/test-parser.js              # ตัวแปลงคำสั่ง Luau/JSON
```

ทั้งหมดรันใน CI (`.github/workflows/test.yml`) บน Ubuntu และ Windows · รายละเอียดโมดูลอยู่ใน [`zxscript-extension/README.md`](zxscript-extension/README.md) · ประวัติเวอร์ชันอยู่ใน [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

</details>

---

<a id="english"></a>

<div align="center">

## English

**ZXScript turns a free web AI chat into an autonomous Roblox Studio developer.**
No API keys, no extra subscriptions — it drives the chat you already use and runs the tool calls in Studio through the official MCP server.

`start.bat` → enable **Studio as MCP Server** → **Load unpacked** `zxscript-extension/` → open DeepSeek / ChatGPT / Claude → press **Start**.

The full Studio toolset (Luau execution, script editing, Explorer inspection, asset insertion, viewport capture) — the live count comes from `list_commands` — every change wrapped in `ChangeHistoryService` so `Ctrl + Z` always works. Stop closes the Studio **it** opened; your own Studio windows are left alone. Run `doctor.bat` for a 13-point health check.

</div>

---

<div align="center">

**GNU General Public License v3.0** · พัฒนาโดย **[ZXD44 (ZirconX)](https://github.com/ZXD44)** · [www.zirconx.xyz](https://www.zirconx.xyz)

<sub>สร้างด้วยความตั้งใจสำหรับคนที่อยากทำเกม ไม่ใช่แค่เขียนโค้ด</sub>

</div>
