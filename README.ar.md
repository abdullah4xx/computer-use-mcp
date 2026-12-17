[English](README.md) · **العربية**

<div dir="rtl">

# computer-use-mcp

خادم MCP محلي (stdio) للتحكم الكامل بسطح مكتب Hyprland/Wayland من OpenCode.

## بداية سريعة

```bash
pnpm install
pnpm run build
pnpm run smoke
```

سجّله في `~/.config/opencode/opencode.jsonc` كخادم MCP محلي باسم `computer` مع `type: "local"` و`disabled: false`. كل متغيرات البيئة في [`SETTINGS.md`](SETTINGS.md).

## الأدوات

فيه 102 أداة تغطي: الإدخال، الشاشة، النوافذ ومساحات العمل، الحافظة، الوسائط، النظام، الملفات، اللقطات والتسجيلات، إجراءات الواجهة، نقل الملفات، والسلامة. الأفضل استخدام الأدوات المجمّعة (`window_layout` و`file_ops` و`screen_ctl`) و`operator_sequence` للمهام متعددة الخطوات، لأنها تقلّل الذهاب والإياب مع الـ agent.

## ملاحظات مهمة

- سجل تدقيق (audit) لكل العمليات في `~/.config/computer-use-mcp/audit.jsonl`.
- الإدخال «بشري» افتراضياً: مسارات ماوس مرئية وتوقيت كتابة يشبه الإنسان، مع رجوع تلقائي لحركة الـ agent العادية إذا فشل المخطِّط.
- فيه قسم **Kill switch** (إيقاف طوارئ) موصوف في [README الإنجليزي](README.md).

التفاصيل الكاملة والأمثلة في [README الإنجليزي](README.md).

## الترخيص

هذا المشروع تحت [رخصة MIT](LICENSE).

</div>
