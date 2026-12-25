# 心靈轉折王｜校園正向靜思語即時多人連線卡牌遊戲

專為 **手機、平板、電腦多裝置同時連線** 設計的正向卡牌遊戲。內建 **100 句靜思語心法卡** 與 **100 題四大情境卡**（國小校園 25 題／國中以上校園 25 題／家庭情境 25 題／一般大眾 25 題，可自由單選或全部混合），採用**統一三主色（靜心松綠／鎏金琥珀／暮陶紅）與暖宣紙材質**，支援：
- **🏠 同區網即時連線**（一鍵啟動，零外部依賴，可 100% 離線執行）
- **☁️ 跨區域網路 Supabase 即時連線**（不同 Wi-Fi、4G／5G、不同學校或家庭皆可同房遊玩，並可直接放上 GitHub Pages！）

---

## 一鍵啟動（本機／教室同 Wi-Fi）

1. 確認電腦已安裝 **Node.js 18 以上**（[nodejs.org](https://nodejs.org) 選 LTS 版，裝一次即可）。
2. 啟動方式：
   - **Windows**：雙擊 **`啟動遊戲.bat`**（會自動啟動伺服器並開啟瀏覽器）。
   - **macOS**：雙擊 **`start.command`**（首次若需權限：`chmod +x start.command`）。
   - **Linux／終端機**：執行 `./start.sh` 或 `npm run open`。
3. 視窗會顯示同 Wi-Fi 的區網網址（例如 `http://192.168.1.114:3000`），房主建立房間後把 **4 碼房號** 或 **邀請連結** 傳給大家即可加入（3～8 人，支援 **AI 練習夥伴** 與 **📺 教師投影幕／觀戰模式**）。

---

## 跨區域網路連線（使用 Supabase，支援 GitHub Pages）

讓不同家庭、學校或行動網路（4G／5G）的夥伴同時開房遊玩：

### 步驟 1：建立 Supabase 資料表
1. 前往 [supabase.com](https://supabase.com) 建立免費專案。
2. 左側點 **SQL Editor → New query**，將專案內 **`supabase-schema.sql`** 全部貼上並按 **Run**（會建立 `jingsi_rooms` 資料表、樂觀鎖 `version`、RLS 規則與 Realtime 推送）。

### 步驟 2：填入專案金鑰（兩種方式擇一）
- **方式 A（推薦部署前設定）**：到 Supabase **Project Settings → API** 複製 **Project URL** 與 **anon / publishable key**，填入 **`config.js`**：
  ```js
  window.JINGSI_CONFIG = {
    SUPABASE_URL: 'https://你的專案.supabase.co',
    SUPABASE_ANON_KEY: '你的-anon-or-publishable-key',
  };
  ```
- **方式 B（免改檔，網頁內直接貼上）**：開啟遊戲首頁 → 點左上角 **「連線模式設定」** → 切到 **「跨網路 Supabase」** → 貼上 URL 與 Key → 按 **「測試並儲存連線」**。

> 若部署在 **Render／Zeabur／Railway**，也可設定環境變數 `SUPABASE_URL` 與 `SUPABASE_ANON_KEY`，系統會自動提供前端使用。

---

## 上傳到 GitHub 與免費公開部署

1. 在 GitHub 建立新 Repository（例如 `jingsi-card-game`），將這個資料夾內的全部檔案直接拖曳上傳即可（無子資料夾，一次全選上傳）。
2. **部署方式擇一**：
   - **Render / Zeabur / Railway（最推薦，伺服器嚴格防偷看匿名身分）**：直接連接 GitHub Repository，Render 會自動讀取 `render.yaml`（啟動指令 `node server.js`、健康檢查 `/healthz`）。
   - **GitHub Pages（免伺服器，搭配 Supabase 跨網路模式）**：填入 `config.js` 後，在 GitHub Repo 的 **Settings → Pages** 選擇 Branch `main` 與根目錄 `/ (root)` 即可直接發佈！

---

## 遊戲內容與正向競技規則（無攻擊、不扣分）

- **公平隨機抽牌**：開局 5 張與每回合補牌皆以蓋牌形式從隨機洗好的 100 張牌庫親手抽出（支援單張翻牌與一次抽完）。
- **錦囊妙計卡（大廳可切換 `經典純淨版` / `刺激錦囊版`）**：開局每人蓋牌抽出 1 張（20 張錦囊牌堆，5 種各 4 張）：
  - **🌟 信心加倍**（出招暗用）：獲選得分由 `+2` 變 `+4`，沒中不扣分。
  - **🌪️ 心念轉折**（選牌前用）：將手上 1～5 張牌放回牌堆底，重新蓋牌抽出等量新牌。
  - **🔍 三選一錦囊**（選牌前用）：從牌庫秘密抽出 3 張蓋牌翻開，挑 1 張加入手牌，另 2 張洗回牌庫。
  - **🪞 餘韻留存**（出招暗用）：這回合打出的靜思語會保留在手上，下回合還能再出一次！
  - **🧭 智慧指引**（選牌前用）：從牌庫秘密精選 1 張最契合本回合情境的靜思語加入手牌！
- **公平輪流制**：支援「輪數制（預設）」與「目標分制（達標後仍補完當輪）」。
- **獲選提案 +2 分**：當事人贈送感受回饋貼紙（`最覺得被懂`／`明天就想試試`／`聽了心情變輕鬆`／`角度超有智慧`）。
- **🔥 連勝火花 +1 分**：連續 2 回合以上被選中獲得連勝加分。
- **🤝 貼心共鳴（匿名押寶）**：每人每局 2 張押寶券（當事人與本人不可押自己），押中 +1 分，連中 2 次再 +1 分。
- **❤️ 真心加溫（雙贏經濟）**：每回合免費送 1 顆愛心。作者 +1 分（單回合上限 +2 分）；送出者得 1 枚暖心徽章，集滿 2 枚自動兌換 +1 分！
- **特別獎項**：智慧點燈獎（獲選）、心電感應王（押中）、送暖小天使（主動送暖）、最暖人心獎（收到加溫）。
- **課堂覆盤**：結束畫面附「本局溫暖金句回顧牆」，支援一鍵複製文字與列印學習單。

---

## 資料夾結構

```text
jingsi-card-game/          # 完全單層結構，無任何子資料夾
├── .gitattributes         # 跨平台換行設定
├── .gitignore             # Git 忽略清單
├── Dockerfile             # 容器部署設定
├── package.json           # Node.js 專案與啟動腳本
├── render.yaml            # Render 一鍵部署設定
├── server.js              # 零依賴區網／主機即時伺服器（含靜態白名單保護）
├── supabase-schema.sql    # Supabase 資料表、RLS 與 Realtime 設定
├── index.html             # 三主色和紙質感響應式前端介面
├── data.js                # 共用題庫（100 句靜思語 × 100 題四大情境卡）
├── config.js              # 選填 Supabase 預設連線設定
├── supabase-mode.js       # Supabase 跨網路即時同步引擎
├── 啟動遊戲.bat            # Windows 一鍵啟動
├── start.command          # macOS 一鍵啟動
├── start.sh               # Linux 一鍵啟動
└── README.md              # 本說明文件
```
