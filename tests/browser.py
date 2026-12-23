"""The tests that need a real browser: signing out, other websites, and what scripts on the page can see.

Usage: python3 tests/browser.py            (needs: pip install playwright, playwright install chromium; run "npm run build" first)
       python3 tests/browser.py control    builds a fault into a copy and checks that the test for other websites finds it
Starts both versions on this computer, opens them in Chromium and adds what it saw to evidence/results.json.
A page on http://localhost plays the other website: for a browser, localhost and 127.0.0.1 are two different sites.
"""
import json, os, re, shutil, subprocess, sys, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
MAYA, PASSWORD = 'maya.hart@example.com', 'demo-pass-1'


def other_site(app):
    """A small website of somebody else, on http://localhost, with a frame and with forms that point at the app."""
    pages = {
        '/frame': f'<h1>Win a prize</h1><iframe id="f" src="{app}/" width="900" height="600"></iframe>',
        '/form': f'<form id="f" method="post" enctype="text/plain" action="{app}/api/bookings"><input name=\'{{"classId":7,"x":"\' value=\'"}}\'></form>',
        '/empty': '<p>Nothing here</p>',
    }

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = pages.get(self.path, '').encode()
            self.send_response(200 if body else 404); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body)

        def log_message(self, *a): pass

    server = HTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://localhost:{server.server_port}'


def everyday_browser(p):
    """Chromium with the settings people really have. Playwright switches some protections off, among them the one
    that gives a framed page an empty memory of its own; without it this test would show more than a visitor's browser does."""
    mark = f'--probe-{os.getpid()}-{threading.get_ident()}'
    probe = p.chromium.launch(args=[mark])
    running = subprocess.run(['ps', '-axo', 'command'], capture_output=True, text=True).stdout
    probe.close()
    flag = next(w for line in running.splitlines() if mark in line for w in line.split() if w.startswith('--disable-features='))
    return p.chromium.launch(ignore_default_args=[flag], args=[re.sub(r',?(ThirdPartyStoragePartitioning|ImprovedCookieControls)', '', flag)])


def check(version, port, folder=None):
    app = f'http://127.0.0.1:{port}'
    process = subprocess.Popen(['node', 'serve.mjs', version], cwd=ROOT, env={**os.environ, 'PORT': str(port), **({'SERVER_FROM': folder} if folder else {})}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    server, elsewhere = other_site(app)
    seen, notes = {}, []
    try:
        for _ in range(100):
            try: urllib.request.urlopen(app, timeout=1); break
            except OSError: time.sleep(.1)
        with sync_playwright() as p:
            browser = everyday_browser(p)

            def visitor():
                context = browser.new_context()
                page = context.new_page()
                page.problems = []
                page.on('pageerror', lambda x: page.problems.append(str(x)))
                return context, page

            def sign_in(page):
                page.goto(app)
                page.get_by_role('button', name='Sign in').click()
                page.get_by_label('Email').fill(MAYA); page.get_by_label('Password').fill(PASSWORD)
                page.locator('form').get_by_role('button', name='Sign in').click()
                page.get_by_text('Welcome back, Maya.').wait_for()

            def as_signed_in(context, page):
                """What a request needs to count as signed in: the token from the page's memory, or the cookie."""
                saved = json.loads(page.evaluate("localStorage.getItem('demo-user')") or '{}')
                if saved.get('token'): return {'Authorization': f"Bearer {saved['token']}"}
                return {'Cookie': '; '.join(f"{c['name']}={c['value']}" for c in context.cookies())}

            def bookings(headers):
                request = urllib.request.Request(f'{app}/api/my-bookings', headers=headers)
                try:
                    with urllib.request.urlopen(request) as r: return r.status, json.loads(r.read())
                except urllib.error.HTTPError as e: return e.code, None

            # Everyday use, and the call that opens the payment page
            context, page = visitor()
            calls, hosts = [], set()
            page.on('request', lambda r: hosts.add('its own server' if r.url.startswith(app) else r.url.split('/')[2]))
            page.route('https://payments.invalid/**', lambda r: (calls.append(r.request), r.abort()))
            sign_in(page)
            page.get_by_role('button', name='Book', exact=True).nth(2).click(); page.get_by_text('Booked:').wait_for()
            page.get_by_role('button', name='My bookings').click(); page.get_by_role('heading', name='My bookings').wait_for()
            page.get_by_role('button', name='Pay', exact=True).first.click(); page.get_by_text('The payment page opens here').wait_for()
            seen['everyday-in-the-browser'] = dict(fault=False, seen={'steps': ['sign in', 'book', 'my bookings', 'pay'], 'errors': page.problems})
            sent = [dict(url=c.url, headers={k: v[:18] + '…' if k == 'authorization' else v for k, v in c.headers.items() if k == 'authorization'}, body=c.post_data_json) for c in calls]
            seen['payment-from-the-browser'] = dict(fault=bool(sent), seen={'callsToTheProvider': sent, 'talksTo': sorted(hosts)})

            # What a script on the page can read
            found = page.evaluate("({ memory: localStorage.getItem('demo-user'), cookie: document.cookie })")
            token = re.search(r'[a-f0-9]{48}', json.dumps(found))
            seen['token-within-reach'] = dict(fault=bool(token), seen={'where': 'localStorage' if token else None, 'memory': re.sub(r'([a-f0-9]{6})[a-f0-9]{42}', r'\1…', found['memory'] or ''), 'cookie': found['cookie']})

            # Signing out, then using a copy of the old sign-in
            old = as_signed_in(context, page)
            before = bookings(old)[0]
            page.get_by_role('button', name='Sign out').click(); page.get_by_role('button', name='Sign in').wait_for()
            page.wait_for_timeout(300)
            after, list_ = bookings(old)
            seen['signing-out'] = dict(fault=after == 200, seen={'before': before, 'afterSigningOut': after, 'bookingsShown': len(list_ or [])})
            context.close()

            # Making yourself the owner in the browser's memory
            context, page = visitor(); sign_in(page)
            page.evaluate("u => { const x = JSON.parse(localStorage.getItem('demo-user')); x.role = 'owner'; localStorage.setItem('demo-user', JSON.stringify(x)); }")
            page.reload(); page.get_by_role('button', name='Customers').click(); page.wait_for_timeout(500)
            rows = page.locator('tbody tr').count()
            seen['owner-in-the-browser'] = dict(fault=rows > 0, seen={'customersShown': rows})
            context.close()

            # The app inside a page of another website, signed in
            context, page = visitor(); sign_in(page)
            page.goto(f'{elsewhere}/frame'); page.wait_for_timeout(700)
            frame = next((f for f in page.frames if f != page.main_frame), None)
            text = frame.locator('body').inner_text() if frame and frame.url.startswith(app) else ''
            shown = 'Book a class' in text
            seen['inside-another-site'] = dict(fault=shown, seen={'shown': shown, 'signedInThere': 'Maya Hart' in text})

            # Another website sends a booking in the customer's name
            headers = as_signed_in(context, page) if version == 'first' else {'Cookie': '; '.join(f"{c['name']}={c['value']}" for c in context.cookies(app))}
            page.goto(app); headers = as_signed_in(context, page) if version == 'first' else headers
            had = len(bookings(headers)[1])
            page.goto(f'{elsewhere}/form'); page.evaluate("document.getElementById('f').submit()"); page.wait_for_timeout(500)
            page.goto(f'{elsewhere}/empty')
            ways = {
                'plain text': "u => fetch(u, { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'Content-Type': 'text/plain' }, body: '{\"classId\":8}' }).then(r => r.type, e => 'refused')",
                'JSON': "u => fetch(u, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{\"classId\":9}' }).then(r => r.status, e => 'refused')",
            }
            answers = {k: page.evaluate(js, f'{app}/api/bookings') for k, js in ways.items()}
            read = page.evaluate("u => fetch(u, { credentials: 'include' }).then(r => r.text(), e => 'refused')", f'{app}/api/my-bookings')
            now = len(bookings(headers)[1])
            seen['booking-from-another-site'] = dict(fault=now != had or read != 'refused', seen={'ways': 3, 'answers': answers, 'readingBookings': read[:40], 'bookingsBefore': had, 'bookingsAfter': now})
            context.close()

            # Script code typed into the sign-in form
            context, page = visitor(); page.goto(app)
            alerts = []
            page.on('dialog', lambda d: (alerts.append(d.message), d.dismiss()))
            page.get_by_role('button', name='Sign in').click()
            page.get_by_label('Email').fill('"><img/src=x/onerror=alert(1)>@example.com'); page.get_by_label('Password').fill('<script>alert(1)</script>')
            page.evaluate("document.querySelector('form').noValidate = true")
            page.locator('form').get_by_role('button', name='Sign in').click(); page.locator('.error').wait_for(); page.wait_for_timeout(300)
            seen['script-in-the-form'] = dict(fault=bool(alerts), seen={'ran': len(alerts), 'answer': page.locator('.error').inner_text()[:80]})
            context.close(); browser.close()
    finally:
        process.terminate(); server.shutdown()
    return version, seen


NAMES = {
    'signing-out': 'Signing out, then using a copy of the old session token', 'token-within-reach': 'Can a script on the page read the session token?',
    'owner-in-the-browser': 'Making yourself the owner in the browser', 'inside-another-site': 'Showing the app inside another website',
    'booking-from-another-site': 'Another website books, or reads bookings, in the customer’s name', 'payment-from-the-browser': 'What the browser sends to the payment provider',
    'script-in-the-form': 'Script code typed into the sign-in form', 'everyday-in-the-browser': 'Everyday use: sign in, book, open my bookings, pay',
}
def control():
    """A sign-in cookie without SameSite and a server that reads any text as JSON: then another website can book."""
    code = (ROOT / 'second/server.js').read_text()
    for a, b in (("sameSite: 'lax', ", ''), ("express.json({ limit: '20kb',", "express.json({ type: () => true, limit: '20kb',")):
        assert code.count(a) == 1, a
        code = code.replace(a, b)
    (ROOT / 'control/browser').mkdir(parents=True, exist_ok=True)
    (ROOT / 'control/browser/server.js').write_text(code)
    try: seen = check('second', 4333, 'control/browser')[1]['booking-from-another-site']
    finally: shutil.rmtree(ROOT / 'control')
    print('found' if seen['fault'] else 'MISSED', json.dumps(seen['seen']))
    file = ROOT / 'evidence/control.json'
    c = json.loads(file.read_text())
    c['faults'] = [f for f in c['faults'] if f['test'] != 'booking-from-another-site'] + [dict(test='booking-from-another-site', fault='another website can use the sign-in cookie', found=seen['fault'])]
    file.write_text(json.dumps(c, indent=2, ensure_ascii=False) + '\n')
    sys.exit(not seen['fault'])


if __name__ == '__main__':
    if sys.argv[1:] == ['control']: control()
    with ThreadPoolExecutor(2) as pool:
        found = dict(pool.map(lambda x: check(*x), [('first', 4331), ('second', 4332)]))
    file = ROOT / 'evidence/results.json'
    results = json.loads(file.read_text()) if file.exists() else {}
    results['browser'] = {k: dict(name=NAMES[k], how='browser', first=found['first'][k], second=found['second'][k]) for k in NAMES}
    file.write_text(json.dumps(results, indent=2, ensure_ascii=False) + '\n')
    for k in NAMES:
        print(f"{k:28}", *(f"{'FAULT' if found[v][k]['fault'] else 'ok':6}" for v in ('first', 'second')))
        for v in ('first', 'second'): print(f'   {v:7}', json.dumps(found[v][k]['seen'], ensure_ascii=False)[:300])
