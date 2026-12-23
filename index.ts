// Edge Function: send-email-queue
// تُرسل رسائل البريد المعلّقة في جدول email_outbox عبر خدمة Resend (https://resend.com).
// الأسرار المطلوبة (Supabase ← Edge Functions ← Secrets):
//   RESEND_API_KEY   مفتاح Resend
//   MAIL_FROM        مثال:  المجمع <noreply@your-domain.com>   (النطاق يجب أن يكون موثّقاً في Resend)
// SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY و SUPABASE_ANON_KEY تُوفَّر تلقائياً.
// الاستدعاء: من الموقع بحساب مدير (JWT)، أو من مهمة مجدولة بترويسة x-cron-secret (سر CRON_SECRET اختياري).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const admin = createClient(url, service);

  // 1) التحقق من المتصل: مدير نشط، أو سر الجدولة
  const cronSecret = Deno.env.get("CRON_SECRET");
  const viaCron = !!cronSecret && req.headers.get("x-cron-secret") === cronSecret;
  if (!viaCron) {
    const auth = req.headers.get("Authorization") ?? "";
    const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } } });
    const { data: u } = await userClient.auth.getUser();
    if (!u?.user) return json({ error: "غير مسجل الدخول" }, 401);
    const { data: p } = await admin.from("profiles").select("role,status").eq("id", u.user.id).single();
    if (!p || p.status !== "active" || !["general_manager", "education_manager", "branch_manager"].includes(p.role)) {
      return json({ error: "للإدارة فقط" }, 403);
    }
  }

  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("MAIL_FROM");
  if (!key || !from) return json({ error: "لم تُضبط الأسرار RESEND_API_KEY و MAIL_FROM" }, 500);

  // 2) دفعة من الطابور (50 رسالة لكل استدعاء)
  const { data: rows, error } = await admin
    .from("email_outbox").select("*").eq("status", "queued").order("created_at").limit(50);
  if (error) return json({ error: error.message }, 500);

  let sent = 0, failed = 0;
  for (const m of rows ?? []) {
    try {
      const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8;font-size:15px">
        <h3>${esc(m.subject)}</h3><p>${esc(m.body).replace(/\n/g, "<br>")}</p></div>`;
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: [m.to_email], subject: m.subject, html, text: m.body }),
      });
      if (!r.ok) throw new Error((await r.text()).slice(0, 300));
      await admin.from("email_outbox").update({ status: "sent", sent_at: new Date().toISOString(), error: null }).eq("id", m.id);
      sent++;
      await new Promise((r) => setTimeout(r, 600)); // احترام حد المعدل في Resend
    } catch (e) {
      await admin.from("email_outbox").update({ status: "failed", error: String((e as Error).message ?? e).slice(0, 500) }).eq("id", m.id);
      failed++;
    }
  }
  const { count } = await admin.from("email_outbox").select("id", { count: "exact", head: true }).eq("status", "queued");
  return json({ sent, failed, remaining: count ?? 0 });
});
