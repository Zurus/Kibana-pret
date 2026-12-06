/* Kibana Log Viewer — с поддержкой exception.stacktrace и @timestamp, API для popup
 *
 * v2.4:
 *  - сохраняется ПОСЛЕДНИЙ запрос Kibana /internal/search/opensearch (URL, method, headers, body);
 *  - перехват запроса идёт через fetch И XMLHttpRequest (legacy-клиент Kibana шлёт через XHR);
 *  - on-demand export: быстрый путь — если результат целиком уже в последнем ответе,
 *    .txt собирается из памяти без новых сетевых запросов;
 *  - иначе повторяемый пагинируемый запрос: unwrap params.body / search_source / плоский body,
 *    search_after + _id tiebreaker, size не меньше исходного, без aggs/highlight,
 *    лимит 50 000 строк, отмена через AbortController;
 *  - тумблер «Автоматически накапливать логи»: при выключенном накоплении
 *    JSON-ответ не парсится (для быстрого пути хранится сырой текст, парсится по кнопке).
 */
(function () {
    'use strict';

    const API_PATH = '/internal/search/opensearch';
    const FAB_ID   = 'kbv-fab';
    const MODAL_ID = 'kbv-modal';
    const MAX_LOGS = 20000;
    const RENDER_CAP = 2000; // в модалке показываем последние N строк, всё остальное — в экспорте
    const RENDER_DEBOUNCE_MS = 250;

    const EXPORT_PAGE_SIZE = 1000;
    const MAX_EXPORT_ROWS = 50000;

    const allLogs = [];
    const seenIds = new Set();
    let showStacks = true;
    let renderedCount = 0;
    let renderStart = 0; // индекс первой отрисованной строки в allLogs (окно последних RENDER_CAP)
    let currentFilter = '';
    let renderTimer = 0;

    let autoCapture = false; // Уровень 2: по умолчанию страница не накапливает логи

    // Последний перехваченный запрос — только метаданные, ответ не парсим для этого
    let lastRequest = null;

    // Последний ответ на этот запрос — для быстрого пути экспорта
    // { logs: [...], total: N, relation: null|'eq'|'gte' }
    let lastResponse = null;
    // Сырой текст ответа (режим без накопления): не парсится на каждый поиск,
    // парсится один раз при нажатии «Выгрузить»
    let lastResponseText = null;

    // Состояние on-demand export
    let exportState = {
        running: false,
        done: 0,
        total: 0,
        error: null,
        limited: false,
        cancelled: false,
        result: null
    };
    let exportAbort = null;

    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const isSearchResponse = d =>
        d && d.rawResponse && d.rawResponse.hits && Array.isArray(d.rawResponse.hits.hits);

    const fastCmp = (a, b) => {
        const x = a.tsIso || a.ts || '';
        const y = b.tsIso || b.ts || '';
        return x < y ? -1 : x > y ? 1 : 0;
    };

    // ------------------------------------------------------------
    // Парсинг логов
    // ------------------------------------------------------------
    // Самый глубокий элемент цепи exception.caused_by (root cause);
    // если caused_by нет — null, чтобы не дублировать верхнее исключение
    function deepestCause(ex) {
        try {
            if (!ex || !Array.isArray(ex.caused_by) || !ex.caused_by.length) return null;
            let c = ex;
            while (c && Array.isArray(c.caused_by) && c.caused_by.length) {
                c = c.caused_by[c.caused_by.length - 1];
            }
            return c;
        } catch (e) { return null; }
    }

    function extractLogs(data) {
        return (data.rawResponse.hits.hits || []).map(h => {
            const src = h._source || {};
            const parsed = src.parsed || {};
            let app = {};
            if (parsed.app && typeof parsed.app === 'object') {
                for (const k of Object.keys(parsed.app)) {
                    const v = parsed.app[k];
                    if (v && typeof v === 'object') Object.assign(app, v);
                }
            }

            const ex = app.exception || null;
            const k8s = src.kubernetes || {};

            // Версия сборки: тег в конце container_image, запасной вариант — labels.version
            let ver = '';
            const imgTag = (k8s.container_image || '').match(/:([^:/]+)$/);
            if (imgTag) ver = imgTag[1];
            else if (k8s.labels && k8s.labels.version) ver = k8s.labels.version;

            const rc = deepestCause(ex);

            const l = {
                id:       h._id || '',
                tsIso:    src['@timestamp'] || '',
                ts:       app.timestamp || src['@timestamp'] || '',
                level:    String(app.level || 'INFO').toUpperCase(),
                logger:   app.logger || '',
                thread:   app.thread || '',
                message:  app.message || '',
                host:     app.host || k8s.pod_name || '',
                pod:      k8s.pod_name || '',
                ns:       k8s.namespace_name || '',
                node:     k8s.node_name || '',
                ver:      ver,
                exClass:   ex?.class      || '',
                exMessage: ex?.message    || '',
                exStack:   ex?.stacktrace || '',
                rcClass:   rc?.class      || '',
                rcMessage: rc?.message    || '',
                rcStack:   rc?.stacktrace || '',
            };
            l._s = (l.message + ' ' + l.logger + ' ' + l.thread + ' ' +
                    l.host + ' ' + l.node + ' ' + l.exStack + ' ' + l.exMessage + ' ' +
                    l.rcClass + ' ' + l.rcMessage).toLowerCase();
            return l;
        });
    }

    function trimLogs() {
        if (allLogs.length <= MAX_LOGS) return;
        const dropped = allLogs.splice(0, allLogs.length - MAX_LOGS);
        for (const l of dropped) {
            seenIds.delete(l.id);
            if (l._el) { l._el.remove(); l._el = null; }
        }
        renderedCount = Math.max(0, renderedCount - dropped.length);
        renderStart = Math.max(0, renderStart - dropped.length);
    }

    function modalVisible() {
        const m = document.getElementById(MODAL_ID);
        return !!(m && m.style.display !== 'none');
    }

    function scheduleRender() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = 0;
            appendNewLogs();
        }, RENDER_DEBOUNCE_MS);
    }

    function handleResponse(data) {
        if (!isSearchResponse(data)) return;

        // Последний ответ — для быстрого пути экспорта (экстракция один раз)
        const t = data.rawResponse.hits.total;
        lastResponse = {
            logs: extractLogs(data),
            total: readTotal(data),
            relation: (t && typeof t === 'object') ? t.relation || null : null
        };

        if (!autoCapture) return;

        let added = 0;
        for (const l of lastResponse.logs) {
            if (l.id && seenIds.has(l.id)) continue;
            if (l.id) seenIds.add(l.id);
            allLogs.push(l);
            added++;
        }
        if (!added) return;
        trimLogs();
        updateFab();
        if (modalVisible()) scheduleRender();
    }

    // ------------------------------------------------------------
    // Перехват и сохранение последнего запроса
    // ------------------------------------------------------------
    function headersToObject(headers) {
        const out = {};
        try {
            if (headers) {
                if (typeof headers.forEach === 'function') {
                    headers.forEach((v, k) => { out[k] = v; });
                } else if (typeof headers === 'object') {
                    for (const k of Object.keys(headers)) out[k] = headers[k];
                }
            }
        } catch (_) {}
        return out;
    }

    function captureRequest(url, init) {
        try {
            const i = init || {};
            let body = i.body;
            if (body && typeof body !== 'string') body = JSON.stringify(body);

            lastRequest = {
                url: String(url),
                method: String(i.method || 'POST').toUpperCase(),
                headers: headersToObject(i.headers),
                body: body || '',
                ts: Date.now()
            };
            // Ответа на этот запрос ещё нет — сбрасываем данные быстрого пути
            lastResponse = null;
            lastResponseText = null;
            // Новый поиск — результат предыдущей выгрузки уже не актуален
            if (!exportState.running) {
                exportState = { running: false, done: 0, total: 0, error: null, limited: false, cancelled: false, result: null };
            }
            updateFab();
        } catch (_) {}
    }

    function lastRequestMeta() {
        if (!lastRequest) {
            return { hasRequest: false, ts: 0, bodySize: 0 };
        }
        return {
            hasRequest: true,
            url: lastRequest.url,
            method: lastRequest.method,
            ts: lastRequest.ts,
            bodySize: lastRequest.body ? lastRequest.body.length : 0
        };
    }

    // ------------------------------------------------------------
    // On-demand export
    // ------------------------------------------------------------
    function readTotal(data) {
        const t = data?.rawResponse?.hits?.total;
        if (typeof t === 'number') return t;
        if (t && typeof t === 'object' && typeof t.value === 'number') return t.value;
        return 0;
    }

    function ensureIdTiebreaker(body) {
        if (body.sort == null) body.sort = [];
        else if (!Array.isArray(body.sort)) body.sort = [body.sort];
        const hasId = body.sort.some(s => {
            const key = typeof s === 'string' ? s : Object.keys(s || {})[0];
            return key === '_id';
        });
        if (!hasId) body.sort.push({ '_id': 'asc' });
    }

    function exportStatus() {
        return {
            running: exportState.running,
            done: exportState.done,
            total: exportState.total,
            error: exportState.error,
            limited: exportState.limited,
            cancelled: exportState.cancelled,
            hasResult: !!exportState.result,
            hasRequest: !!lastRequest
        };
    }

    function cancelExport() {
        if (!exportState.running) return;
        exportState.cancelled = true;
        exportState.running = false;
        exportState.error = 'Выгрузка отменена';
        try { exportAbort && exportAbort.abort(); } catch (_) {}
        updateFab();
    }

    function ensureLastResponse() {
        if (lastResponse) return lastResponse;
        if (lastResponseText) {
            const text = lastResponseText;
            lastResponseText = null;
            try {
                const data = JSON.parse(text);
                if (isSearchResponse(data)) {
                    const t = data.rawResponse.hits.total;
                    lastResponse = {
                        logs: extractLogs(data),
                        total: readTotal(data),
                        relation: (t && typeof t === 'object') ? t.relation || null : null
                    };
                }
            } catch (_) {}
        }
        return lastResponse;
    }

    async function startExport() {
        if (exportState.running) return exportStatus();
        if (!lastRequest) {
            return {
                running: false, done: 0, total: 0,
                error: 'Сначала выполните поиск в Discover',
                limited: false, cancelled: false,
                hasResult: false, hasRequest: false
            };
        }

        // Быстрый путь: результат целиком уже в последнем ответе —
        // без новых сетевых запросов, файл собирается из памяти
        const lr = ensureLastResponse();
        if (lr && lr.total > 0 && lr.relation !== 'gte' && lr.logs.length >= lr.total) {
            const rows = lr.logs.slice().sort(fastCmp);
            exportState = {
                running: false, done: rows.length, total: rows.length,
                error: null, limited: false, cancelled: false,
                result: buildTxt(rows, exportMeta())
            };
            return exportStatus();
        }

        exportState = {
            running: true, done: 0, total: 0,
            error: null, limited: false, cancelled: false, result: null
        };
        exportAbort = new AbortController();

        // Не блокируем popup: запускаем цикл в фоне
        runExportLoop();
        return exportStatus();
    }

    async function runExportLoop() {
        const rows = [];
        // Работаем со своим объектом состояния: если во время выгрузки начнётся
        // новая, старый цикл (умирая) не затрёт её результат
        const st = exportState;
        try {
            const base = JSON.parse(lastRequest.body);

            // Распаковка search body в зависимости от версии Kibana:
            // legacy-клиент (OSD 1.x / Kibana 7) — params.body;
            // новые OpenSearch Dashboards — search_source; плоский формат — само тело
            const wrap = (base.params && typeof base.params === 'object') ? base.params : base;
            const src = (wrap.body && typeof wrap.body === 'object')
                ? wrap.body
                : (wrap.search_source && typeof wrap.search_source === 'object')
                    ? wrap.search_source
                    : wrap;

            // Куда писать search_after: в legacy-формате — внутри body,
            // в search_source-формате — на верхнем уровне, рядом с ним
            const saHost = (src !== base && src === wrap.body) ? src : base;

            // Первый прогон всегда с начала диапазона
            delete saHost.search_after;
            delete src.search_after;
            // size — не меньше исходного (Discover и так шлёт 5000)
            src.size = Math.max(Number(src.size) || 0, EXPORT_PAGE_SIZE);
            src.track_total_hits = true; // иначе total обрезается до 10000 (relation: gte) и выгрузка остановится преждевременно
            ensureIdTiebreaker(src);
            // Поля, раздувающие ответ и не нужные для .txt, из повторяемого запроса вырезаем
            delete src.aggs;
            delete src.aggregations;
            delete src.highlight;
            delete src.stored_fields;
            delete src.script_fields;
            delete src.docvalue_fields;

            let total = null;

            while (true) {
                if (st.cancelled) throw new Error('cancelled');

                // origFetch, а не fetch: повторные запросы экспорта не должны
                // перехватываться нашим же обёртывающим (иначе каждая страница
                // экспорта попадёт в lastRequest и в буфер allLogs)
                const res = await origFetch(lastRequest.url, {
                    method: lastRequest.method,
                    headers: lastRequest.headers,
                    body: JSON.stringify(base),
                    credentials: 'include',
                    signal: exportAbort.signal
                });

                if (!res.ok) throw new Error('Kibana вернула HTTP ' + res.status);

                const data = await res.json();
                if (!isSearchResponse(data)) throw new Error('Неожиданный формат ответа Kibana');

                if (total === null) total = readTotal(data);

                const pageLogs = extractLogs(data);
                rows.push(...pageLogs);

                st.done = rows.length;
                st.total = total || rows.length;

                if (rows.length >= MAX_EXPORT_ROWS) {
                    st.limited = true;
                    break;
                }

                const hits = data.rawResponse.hits.hits;
                const last = hits && hits.length ? hits[hits.length - 1] : null;

                // Нет следующей страницы
                if (!last || !Array.isArray(last.sort) || !last.sort.length) break;
                if (total && rows.length >= total) break;
                if (!hits.length) break;

                saHost.search_after = last.sort;
            }

            rows.sort(fastCmp);
            st.result = buildTxt(rows, exportMeta());
            st.running = false;
        } catch (e) {
            st.running = false;
            if (st.cancelled || e.name === 'AbortError') {
                st.error = 'Выгрузка отменена';
            } else {
                st.error = e.message || String(e);
            }
        }
        updateFab();
    }

    function downloadExport() {
        if (!exportState.result) return;
        const blob = new Blob([exportState.result], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'kibana-export_' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    async function copyExport() {
        if (!exportState.result) return false;
        try {
            await navigator.clipboard.writeText(exportState.result);
            return true;
        } catch (_) {
            return false;
        }
    }

    // ------------------------------------------------------------
    // FAB — кнопка выгрузки (Уровень 2: модалку не открывает)
    //   нет запроса  → 📋 (клик — подсказка)
    //   готов        → ⬇  (клик — начать выгрузку)
    //   идёт         → %  (клик — отменить)
    //   готово       → ✓  (клик — скачать .txt)
    //   ошибка       → ⬇  (клик — повторить)
    // ------------------------------------------------------------
    let toastTimer = 0;

    const fmtInt = n => String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

    function toast(msg) {
        try {
            let t = document.getElementById('kbv-toast');
            if (!t) {
                t = document.createElement('div');
                t.id = 'kbv-toast';
                t.style.cssText = `
                    position: fixed !important; right: 24px !important; bottom: 92px !important;
                    background: #252526 !important; color: #fff !important;
                    padding: 8px 14px !important; border-radius: 6px !important;
                    font-size: 13px !important; font-family: system-ui, sans-serif !important;
                    z-index: 2147483647 !important; box-shadow: 0 2px 12px rgba(0,0,0,.5) !important;
                    border: 1px solid #444 !important; max-width: 340px !important;
                    transition: opacity .4s !important;
                `;
                document.body.appendChild(t);
            }
            t.textContent = msg;
            t.style.opacity = '1';
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2500);
        } catch (_) {}
    }

    function fabState() {
        if (!lastRequest) return 'noReq';
        if (exportState.running) return 'running';
        if (exportState.result) return 'done';
        return 'ready';
    }

    function onFabClick() {
        const st = fabState();
        if (st === 'noReq') { toast('Сначала выполните поиск в Discover'); return; }
        if (st === 'running') { cancelExport(); toast('Выгрузка отменена'); return; }
        if (st === 'done') { downloadExport(); toast('Скачивание: ' + exportState.done + ' строк'); return; }
        startExport().then(s => {
            updateFab();
            if (!s) return;
            if (s.running) toast('Выгрузка началась…');
            else if (s.error) toast(s.error);
            else if (s.hasResult) toast('Готово: ' + s.done + ' строк. Клик — скачать.');
        }).catch(() => {});
    }

    function createFab() {
        const fab = document.createElement('button');
        fab.id = FAB_ID;
        fab.type = 'button';
        fab.title = 'Kibana Log Beautifier';
        fab.style.cssText = `
            position: fixed !important;
            right: 20px !important;
            bottom: 20px !important;
            width: 60px !important;
            height: 60px !important;
            border-radius: 50% !important;
            background: #0e639c !important;
            color: #fff !important;
            border: 2px solid #fff !important;
            cursor: pointer !important;
            font-size: 20px !important;
            font-weight: 700 !important;
            z-index: 2147483647 !important;
            box-shadow: 0 4px 20px rgba(0,0,0,.6) !important;
            padding: 0 !important;
            margin: 0 !important;
            line-height: 1 !important;
            font-family: system-ui, sans-serif !important;
        `;
        fab.addEventListener('click', onFabClick);
        document.body.appendChild(fab);
        return fab;
    }

    function updateFab() {
        if (!document.body) return;
        const st = fabState();
        if (st === 'noReq') return; // до первого поиска кнопку не показываем
        let fab = document.getElementById(FAB_ID);
        if (!fab) fab = createFab();
        const e = exportState;
        let text, title, bg;
        if (st === 'running') {
            const pct = e.total > 0 ? Math.min(99, Math.round(e.done * 100 / e.total)) : null;
            text = pct !== null ? pct + '%' : '…';
            title = 'Выгрузка: ' + (e.total ? fmtInt(e.done) + ' / ' + fmtInt(e.total) : fmtInt(e.done)) + ' строк. Клик — отменить.';
            bg = '#b8860b';
        } else if (st === 'done') {
            text = '✓';
            title = 'Готово: ' + fmtInt(e.done) + ' строк. Клик — скачать .txt.';
            bg = '#2e7d32';
        } else {
            text = '⬇';
            title = e.error ? e.error + '. Клик — повторить.' : 'Выгрузить текущий запрос (клик)';
            bg = '#0e639c';
        }
        fab.textContent = text;
        fab.title = title;
        fab.style.background = bg;
    }

    // ------------------------------------------------------------
    // Модалка
    // ------------------------------------------------------------
    function clearAll() {
        allLogs.length = 0;
        seenIds.clear();
        renderedCount = 0;
        renderStart = 0;
        renderAll();
        updateFab();
    }

    function createModal() {
        const modal = document.createElement('div');
        modal.id = MODAL_ID;
        modal.style.cssText = `
            position: fixed !important;
            inset: 0 !important;
            background: rgba(0,0,0,.65) !important;
            z-index: 2147483647 !important;
            display: none !important;
            align-items: center !important;
            justify-content: center !important;
            font-family: system-ui, -apple-system, sans-serif !important;
        `;
        modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });

        const panel = document.createElement('div');
        panel.style.cssText = `
            width: 96vw !important;
            height: 94vh !important;
            background: #1e1e1e !important;
            color: #d4d4d4 !important;
            border-radius: 8px !important;
            display: flex !important;
            flex-direction: column !important;
            overflow: hidden !important;
            border: 1px solid #333 !important;
            box-shadow: 0 20px 60px rgba(0,0,0,.8) !important;
        `;

        const bar = document.createElement('div');
        bar.style.cssText = `
            display: flex !important; gap: 8px !important; flex-wrap: wrap !important;
            padding: 12px !important; background: #252526 !important;
            border-bottom: 1px solid #333 !important; align-items: center !important;
        `;

        const btnStyle = `
            padding: 6px 14px !important; background: #0e639c !important; color: #fff !important;
            border: none !important; border-radius: 4px !important;
            cursor: pointer !important; font-size: 13px !important; font-family: inherit !important;
        `;

        const bDown = document.createElement('button');
        bDown.textContent = '⬇ Скачать .txt';
        bDown.style.cssText = btnStyle;
        bDown.onclick = downloadTxt;

        const bCopy = document.createElement('button');
        bCopy.textContent = '📋 Копировать';
        bCopy.style.cssText = btnStyle;
        bCopy.onclick = () => {
            navigator.clipboard.writeText(toTxt()).then(() => {
                bCopy.textContent = '✓ Скопировано';
                setTimeout(() => bCopy.textContent = '📋 Копировать', 1200);
            });
        };

        const bStacks = document.createElement('button');
        bStacks.textContent = '📚 Стектрейсы: вкл';
        bStacks.style.cssText = btnStyle + 'background:#3a3a3a !important;';
        bStacks.onclick = () => {
            showStacks = !showStacks;
            bStacks.textContent = showStacks ? '📚 Стектрейсы: вкл' : '📚 Стектрейсы: выкл';
            for (let i = renderStart; i < allLogs.length; i++) allLogs[i]._el = null;
            renderAll();
        };

        const bClear = document.createElement('button');
        bClear.textContent = '🗑 Очистить';
        bClear.style.cssText = btnStyle + 'background:#6b1f1f !important;';
        bClear.onclick = clearAll;

        const search = document.createElement('input');
        search.id = 'kbv-search';
        search.placeholder = 'Поиск (сообщение, логгер, поток, стектрейс)…';
        search.style.cssText = `
            flex: 1 1 200px !important; padding: 6px 10px !important;
            background: #1e1e1e !important; color: #d4d4d4 !important;
            border: 1px solid #3a3a3a !important; border-radius: 4px !important;
            font-family: Consolas, monospace !important; font-size: 12.5px !important;
        `;
        search.oninput = () => {
            currentFilter = search.value.toLowerCase();
            applyFilter(currentFilter);
        };

        const count = document.createElement('span');
        count.id = 'kbv-count';
        count.style.cssText = 'color:#888 !important;font-size:12px !important;white-space:nowrap !important;';

        const bClose = document.createElement('button');
        bClose.textContent = '✕ Закрыть';
        bClose.style.cssText = btnStyle + 'background:#3a3a3a !important;';
        bClose.onclick = closeModal;

        bar.append(bDown, bCopy, bStacks, bClear, search, count, bClose);

        const logs = document.createElement('div');
        logs.id = 'kbv-logs';
        logs.style.cssText = `
            flex: 1 !important; overflow-y: auto !important;
            padding: 12px 16px !important;
            font-family: Consolas, Menlo, monospace !important;
            font-size: 12.5px !important; line-height: 1.5 !important;
            background: #1e1e1e !important;
        `;

        panel.append(bar, logs);
        modal.appendChild(panel);

        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') closeModal();
        });

        document.body.appendChild(modal);
        return modal;
    }

    function openModal() {
        let modal = document.getElementById(MODAL_ID);
        if (!modal) modal = createModal();
        modal.style.display = 'flex';
        renderAll();
    }

    function closeModal() {
        const modal = document.getElementById(MODAL_ID);
        if (modal) modal.style.display = 'none';
    }

    // ------------------------------------------------------------
    // Отрисовка
    // ------------------------------------------------------------
    function logRowHtml(l) {
        const colorOf = lvl => ({
            INFO:'#4ec9b0', WARN:'#dcdcaa', ERROR:'#f48771',
            DEBUG:'#9cdcfe', TRACE:'#8a8a8a', FATAL:'#ff5370'
        }[lvl] || '#4ec9b0');

        const stackBlock = (showStacks && l.exStack) ? `
            <details style="margin-top:6px;border-left:3px solid #6b1f1f;padding-left:8px">
                <summary style="cursor:pointer;color:#f48771">
                    Стектрейс: ${esc(l.exClass || 'exception')}${l.exMessage ? ' — ' + esc(l.exMessage) : ''}
                </summary>
                <pre style="margin:6px 0 0;white-space:pre-wrap;color:#c586c0;font-size:11.5px">${esc(l.exStack)}</pre>
            </details>` : '';

        return `<div class="kbv-log"
            style="padding:6px 0;border-bottom:1px solid #2a2a2a;white-space:pre-wrap;word-break:break-word">
            <div>
              <span style="color:#808080" title="@timestamp (UTC)">${esc(l.tsIso)}</span>
              <span style="color:#7a7a7a">|</span>
              <span style="color:#a8a8a8" title="parsed.timestamp (локальное)">${esc(l.ts)}</span>
              <span style="color:${colorOf(l.level)};font-weight:600"> [${esc(l.level)}]</span>
              <span style="color:#569cd6"> [${esc(l.thread)}]</span>
              <span style="color:#c586c0"> ${esc(l.logger)}</span>
            </div>
            <div style="margin-top:2px">&nbsp;&nbsp;${esc(l.message)}</div>
            ${stackBlock}
        </div>`;
    }

    function createLogEl(l) {
        const tmp = document.createElement('div');
        tmp.innerHTML = logRowHtml(l);
        return tmp.firstElementChild;
    }

    function renderAll() {
        const cont = document.getElementById('kbv-logs');
        if (!cont) return;
        cont.textContent = '';
        renderedCount = 0;

        if (!allLogs.length) {
            cont.innerHTML = '<div style="padding:40px;text-align:center;color:#666">' +
                             'Логов пока нет. Сделайте запрос в Kibana — они появятся здесь.</div>';
            updateCount(0, 0);
            return;
        }

        // Рендерим только последние RENDER_CAP строк; отрисованные ранее элементы
        // вне окна отваливаем, чтобы не держать их в памяти
        renderStart = Math.max(0, allLogs.length - RENDER_CAP);
        for (let i = 0; i < renderStart; i++) allLogs[i]._el = null;
        for (let i = renderStart; i < allLogs.length; i++) {
            const l = allLogs[i];
            if (!l._el) l._el = createLogEl(l);
            cont.appendChild(l._el);
        }
        renderedCount = allLogs.length;
        applyFilter(currentFilter);
    }

    function appendNewLogs() {
        const cont = document.getElementById('kbv-logs');
        if (!allLogs.length) return;
        if (renderedCount === 0) { renderAll(); return; }

        const prevEnd = renderedCount;
        const newStart = Math.max(0, allLogs.length - RENDER_CAP);
        if (newStart > renderStart) {
            // Окно последних N проскочило: вытесняем старые из DOM
            for (let i = renderStart; i < newStart; i++) {
                const el = allLogs[i]._el;
                if (el) { el.remove(); allLogs[i]._el = null; }
            }
            renderStart = newStart;
        }
        for (let i = prevEnd; i < allLogs.length; i++) {
            const l = allLogs[i];
            if (!l._el) l._el = createLogEl(l);
            cont.appendChild(l._el);
        }
        renderedCount = allLogs.length;
        applyFilter(currentFilter);
    }

    function applyFilter(q) {
        let visible = 0;
        for (let i = renderStart; i < allLogs.length; i++) {
            const l = allLogs[i];
            const el = l._el;
            if (!el) continue;
            const ok = !q || l._s.includes(q);
            el.style.display = ok ? '' : 'none';
            if (ok) visible++;
        }
        updateCount(visible, allLogs.length);
    }

    function updateCount(visible, total) {
        const cnt = document.getElementById('kbv-count');
        if (cnt) cnt.textContent = visible + ' / ' + total +
            (total > RENDER_CAP ? ' (показаны последние ' + RENDER_CAP + ')' : '');
    }

    // ------------------------------------------------------------
    // Экспорт буфера в .txt
    // ------------------------------------------------------------
    function formatLog(l) {
        const lines = [];
        const ctx = [];
        if (l.pod)  ctx.push('pod=' + l.pod);
        if (l.ver)  ctx.push('v=' + l.ver);
        if (l.node) ctx.push('node=' + l.node);
        if (l.ns)   ctx.push('ns=' + l.ns);
        lines.push(`${l.tsIso}  ${l.ts}  [${l.level}]  [${l.thread}]  ${l.logger}` +
                   (ctx.length ? '  @ ' + ctx.join(' ') : ''));
        lines.push(`    ${l.message}`);
        if (l.exStack) {
            lines.push('    --- exception ---');
            if (l.exClass)   lines.push(`    class:   ${l.exClass}`);
            if (l.exMessage) lines.push(`    message: ${l.exMessage}`);
            lines.push('    stacktrace:');
            for (const ln of l.exStack.split('\n')) {
                lines.push('        ' + ln);
            }
            if (l.rcClass || l.rcMessage) {
                lines.push('    --- root cause ---');
                if (l.rcClass)   lines.push(`    class:   ${l.rcClass}`);
                if (l.rcMessage) lines.push(`    message: ${l.rcMessage}`);
                if (l.rcStack) {
                    lines.push('    stacktrace:');
                    for (const ln of l.rcStack.split('\n')) {
                        lines.push('        ' + ln);
                    }
                }
            }
        }
        return lines.join('\n');
    }

    // Метаданные последнего запроса для шапки файла (index, временной диапазон)
    function exportMeta() {
        try {
            if (!lastRequest || !lastRequest.body) return null;
            const base = (typeof lastRequest.body === 'string')
                ? JSON.parse(lastRequest.body) : lastRequest.body;
            // та же распаковка, что в runExportLoop
            const wrap = (base.params && typeof base.params === 'object') ? base.params : base;
            const src = (wrap.body && typeof wrap.body === 'object')
                ? wrap.body
                : (wrap.search_source && typeof wrap.search_source === 'object')
                    ? wrap.search_source
                    : wrap;
            const q = src.query || {};
            let range = null;
            if (q.range && q.range['@timestamp']) range = q.range['@timestamp'];
            else if (q.bool && Array.isArray(q.bool.filter)) {
                for (const f of q.bool.filter) {
                    if (f && f.range && f.range['@timestamp']) { range = f.range['@timestamp']; break; }
                }
            }
            return {
                index: (wrap.index || null),
                gte: range ? (range.gte || range.gt || null) : null,
                lte: range ? (range.lte || range.lt || null) : null,
            };
        } catch (e) { return null; }
    }

    function buildTxt(logs, meta) {
        const head =
            `# Kibana logs\n` +
            `# Date:  ${new Date().toISOString()}\n` +
            `# Count: ${logs.length}\n` +
            `# URL:   ${location.href}\n` +
            (meta && meta.index ? `# Index: ${meta.index}\n` : '') +
            (meta && (meta.gte || meta.lte) ? `# Range: ${meta.gte || '?'} .. ${meta.lte || '?'}\n` : '') +
            `# ------------------------------------------------------------\n\n`;
        return head + logs.map(formatLog).join('\n\n');
    }

    function toTxt() {
        return buildTxt(allLogs.slice().sort(fastCmp));
    }

    function downloadTxt() {
        const blob = new Blob([toTxt()], { type: 'text/plain;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'kibana-logs_' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // ------------------------------------------------------------
    // Перехват запросов
    // ------------------------------------------------------------
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
        const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');

        if (url.includes(API_PATH)) {
            captureRequest(url, args[1]);
        }

        const res = await origFetch.apply(this, args);

        try {
            if (url.includes(API_PATH)) {
                if (autoCapture) {
                    res.clone().json().then(handleResponse).catch(() => {});
                } else {
                    // Без накопления не делаем JSON.parse на каждый поиск: держим сырой текст
                    res.clone().text().then(t => { lastResponseText = t; }).catch(() => {});
                }
            }
        } catch (_) {}

        return res;
    };

    // Kibana (legacy http-клиент) шлёт поисковые запросы через XMLHttpRequest,
    // а не fetch — поэтому запрос перехватываем в цепочке open/setRequestHeader/send.
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function (m, u, ...rest) {
        if (String(u).includes(API_PATH)) {
            this.__kbvReq = { method: String(m).toUpperCase(), url: String(u), headers: {} };
            this.addEventListener('load', () => {
                // Без накопления не парсим многмегабайтный ответ на каждый поиск:
                // держим сырой текст и парсим один раз при нажатии «Выгрузить»
                if (autoCapture) {
                    try { handleResponse(JSON.parse(this.responseText)); } catch (_) {}
                } else {
                    lastResponseText = this.responseText;
                }
            });
        }
        return origOpen.call(this, m, u, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        try { if (this.__kbvReq) this.__kbvReq.headers[k] = String(v); } catch (_) {}
        return origSetHeader.call(this, k, v);
    };

    XMLHttpRequest.prototype.send = function (body) {
        try {
            if (this.__kbvReq) {
                captureRequest(this.__kbvReq.url, {
                    method: this.__kbvReq.method,
                    headers: this.__kbvReq.headers,
                    body: body
                });
            }
        } catch (_) {}
        return origSend.call(this, body);
    };

    if (document.body) updateFab();
    else document.addEventListener('DOMContentLoaded', () => {
        if (document.body) updateFab();
    }, { once: true });
    // Прогресс выгрузки на FAB
    setInterval(updateFab, 700);

    // ------------------------------------------------------------
    // Публичный API для popup
    // ------------------------------------------------------------
    window.__kbv = {
        getCount: () => allLogs.length,

        getLogs: () => allLogs.map(l => {
            const c = {};
            for (const k in l) if (!k.startsWith('_')) c[k] = l[k];
            return c;
        }),

        open: () => openModal(),
        close: () => closeModal(),
        clear: clearAll,

        getTxtSample: (n = 3) => buildTxt(allLogs.slice(0, n)),

        // On-demand export
        lastRequestMeta,
        startExport,
        exportStatus,
        cancelExport,
        downloadExport,
        copyExport,

        // Автоматическое накопление логов
        setAutoCapture: v => { autoCapture = !!v; },
        getAutoCapture: () => autoCapture,

        // Отладка/тесты
        refreshFab: updateFab,
        fabState: () => fabState()
    };

    console.log('[KB-Viewer] content.js v2.6 инициализирован, API: window.__kbv');
})();