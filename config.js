// ==================== Supabase 跨區域網路連線設定（選填） ====================
// 若要讓「不同 Wi-Fi／4G／5G、不同學校或家庭」的朋友同時遊玩，
// 或是直接部署在 GitHub Pages（免架伺服器），請填入你的 Supabase 專案資訊：
//
// 1. 到 https://supabase.com 建立免費專案
// 2. 在 SQL Editor 貼上執行 supabase-schema.sql
// 3. 在 Project Settings -> API 複製 Project URL 與 anon/publishable key 貼在下方
//
// 若保持空白，系統會在區網伺服器（啟動遊戲.bat / Render）自動使用本地即時連線，
// 也可以直接在遊戲首頁點「跨網路連線設定」貼上並儲存在瀏覽器。

window.JINGSI_CONFIG = {
  SUPABASE_URL: 'https://slmjsmktslhfjiyljsxj.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable__prjpUoYvo8pHeuQpgjcAA_KpoKvB62',
};
