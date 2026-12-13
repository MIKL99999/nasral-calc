# Калькулятор крон NASRAL 2026 на Cloudflare Workers

Сайт: https://nasral-calc.mikl.workers.dev

Вводишь название игры — калькулятор показывает, сколько крон она даёт на ивенте [NASRAL 2026](https://nasral.pro), сколько получишь при прохождении быстрее HLTB и сколько потеряешь при дропе.

Формула не опубликована: она восстановлена по данным ивента. Как именно — в [docs/formula.md](docs/formula.md), сами данные — в [docs/games.csv](docs/games.csv).

## Что внутри

- `public/index.html` — сама страница.
- `src/index.js` — Worker:
  - `/api/search?name=...` — проксирует поиск игр nasral.pro и кэширует ответы на 10 минут;
  - `/api/known` — точные цены игр ивента: встроенный список, плюс сохранённые в KV, плюс игры, которые проходят прямо сейчас;
  - `/api/hltb?id=...` — статистика игры со страницы HLTB (сколько прошли, сколько всего, бэклог, оценка) для оценки цены, кэш на сутки;
  - `/api/hepega?name=...&year=...&h=...` — метка сложности игры из поиска hepega.com (Easy / Normal / Tough / Brutal), кэш на сутки;
  - cron каждые 15 минут сохраняет в KV стартовую цену игр, которые сейчас проходят стримеры. Так новые игры ивента получают точную цену.
- `src/known.json` — точные цены 201 игры на 13.12.2026 (ключ — id игры в каталоге nasral.pro, а не hltbId).

## Деплой (один раз)

Нужен бесплатный аккаунт на https://dash.cloudflare.com.

```powershell
cd nasral-calc
npm install
npx wrangler login
npx wrangler deploy
```

`wrangler login` откроет браузер, там нужно подтвердить доступ.
`wrangler deploy` сам создаст хранилище KV и выведет адрес вида
`https://nasral-calc.<твой-поддомен>.workers.dev`.

Если wrangler попросит id хранилища KV, создай его вручную:

```powershell
npx wrangler kv namespace create KNOWN
```

Затем впиши полученный `id` в `wrangler.jsonc`, в строку `"kv_namespaces": [{ "binding": "KNOWN", "id": "..." }]`, и повтори `npx wrangler deploy`.

## Включение и выключение обновления данных

Страница `/admin` (например, https://nasral-calc.mikl.workers.dev/admin) показывает, включено ли обновление, когда была последняя проверка и сколько цен сохранено. Там же три кнопки: «Включить», «Выключить» и «Обновить сейчас».

- Для кнопок нужен токен администратора. Он лежит в `ADMIN_TOKEN.txt`, а на сервере хранится в секрете `ADMIN_TOKEN`.
- Новый токен: `npx wrangler secret put ADMIN_TOKEN`.
- Когда обновление выключено, cron ничего не делает, а `/api/known` не запрашивает nasral.pro. Поиск игр продолжает работать.
- То же через API: `POST /api/admin/sync` с телом `{"enabled": false}` и заголовком `Authorization: Bearer <токен>`. Публичный статус: `GET /api/status`.

## Обновление

Поменял файлы — снова выполни `npx wrangler deploy`.

## Локальный запуск

```powershell
npm run dev
```

Страница откроется на http://localhost:8787. Ручной запуск cron: http://localhost:8787/__scheduled

## Лимиты бесплатного тарифа

100 000 запросов в день и 1 000 записей в KV в день. Cron делает около 96 запусков в сутки и пишет в KV только при появлении новой игры.
