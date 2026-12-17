#!/usr/bin/env python3
"""Playwright E2E, responsive, accessibility, security, and edge-state suite."""
from __future__ import annotations

import argparse
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path
from playwright.sync_api import Page, sync_playwright

CODE_DIR = Path(__file__).resolve().parents[2]
ENV_FILE = CODE_DIR / '.env'
DEFAULT_PORT = 3004

CONTRAST_SCRIPT = r"""
() => {
  function parseRgba(str) {
    const m = str && str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  }
  function composite(fg, bg) {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
    ];
  }
  function getBg(el) {
    const stack = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parseRgba(getComputedStyle(cur).backgroundColor);
      if (c && c[3] > 0) stack.push(c);
      cur = cur.parentElement;
    }
    let rgb = [255, 255, 255];
    for (let i = stack.length - 1; i >= 0; i--) {
      rgb = composite(stack[i], rgb);
    }
    return rgb;
  }
  function lum([r, g, b]) {
    const chan = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
  }
  function contrastRatio(rgb1, rgb2) {
    const l1 = lum(rgb1);
    const l2 = lum(rgb2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  const issues = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const checked = new Set();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || checked.has(el)) continue;
    checked.add(el);
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (el.classList.contains('sr-only')) continue;
    const fgRaw = parseRgba(style.color);
    if (!fgRaw || fgRaw[3] === 0) continue;
    const bg = getBg(el);
    const fg = fgRaw[3] < 1 ? composite(fgRaw, bg) : fgRaw.slice(0, 3);
    const ratio = contrastRatio(fg, bg);
    const fontSize = parseFloat(style.fontSize) || 14;
    const weight = parseInt(style.fontWeight, 10) || 400;
    const isLarge = fontSize >= 24 || (fontSize >= 18.67 && weight >= 700);
    const threshold = isLarge ? 3.0 : 4.5;
    if (ratio < threshold) {
      issues.push({
        text: el.innerText.trim().replace(/\s+/g, ' ').slice(0, 40),
        cls: el.className ? String(el.className).slice(0, 40) : el.tagName.toLowerCase(),
        ratio: Number(ratio.toFixed(2)),
        threshold,
        color: style.color,
        bg: `rgb(${bg.map((n) => Math.round(n)).join(',')})`,
      });
    }
  }
  return issues;
}
"""

TOUCH_TARGET_SCRIPT = r"""
() => {
  const failures = [];
  const els = document.querySelectorAll('button, a, input:not([type="hidden"]), select, textarea');
  for (const el of els) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || el.closest('[hidden]')) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) continue;
    // Small inline text links like subtle-link at 0px on mobile or checkboxes don't apply
    if (el.tagName === 'INPUT' && el.type === 'checkbox') continue;
    if (style.fontSize === '0px') continue;
    if (rect.height < 44 && rect.width < 44) {
      failures.push({
        label: (el.getAttribute('aria-label') || el.textContent || el.id || el.tagName).trim().slice(0, 40),
        cls: String(el.className || ''),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    } else if (rect.height < 44) {
      // Single-line text-buttons/pills under 44px height
      const tag = el.tagName.toLowerCase();
      if (tag === 'button' && !el.closest('.filter-bar') && !el.classList.contains('summary-main') && !el.classList.contains('history-link')) {
        failures.push({
          label: (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40),
          cls: String(el.className || ''),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
  }
  return failures;
}
"""


def load_env_file() -> dict[str, str]:
    data = os.environ.copy()
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text().splitlines():
            s = line.strip()
            if not s or s.startswith('#') or '=' not in s:
                continue
            k, v = s.split('=', 1)
            data[k.strip()] = v.strip()
    return data


def wait_for_health(url: str) -> None:
    deadline = time.time() + 15
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f'{url}/api/health', timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError('Server did not become healthy')


def make_png_bytes(width: int = 32, height: int = 32, rgb: tuple[int, int, int] = (220, 80, 60)) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack('!I', len(data)) + tag + data + struct.pack('!I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack('!IIBBBBB', width, height, 8, 2, 0, 0, 0)
    row = b'\x00' + bytes(rgb) * width
    idat = zlib.compress(row * height)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', idat) + chunk(b'IEND', b'')


def assert_no_horizontal_overflow(page: Page, context_name: str) -> None:
    overflow = page.evaluate('() => document.documentElement.scrollWidth > window.innerWidth')
    assert not overflow, f'Horizontal overflow on {context_name}'


def record_contrast(page: Page, screen_label: str, findings: dict[str, list[dict]]) -> None:
    issues = page.evaluate(CONTRAST_SCRIPT)
    if issues:
        findings[screen_label] = issues


def save_shot(page: Page, shots_dir: Path | None, name: str) -> None:
    if not shots_dir:
        return
    shots_dir.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(shots_dir / name), full_page=False)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--shots-dir', default='')
    args = parser.parse_args()
    shots_dir = Path(args.shots_dir) if args.shots_dir else None

    env = load_env_file()
    if not env.get('GEMINI_API_KEY'):
        print('ERROR: GEMINI_API_KEY missing in .env', file=sys.stderr)
        return 2

    url = f'http://localhost:{DEFAULT_PORT}'
    env['NODE_ENV'] = 'production'
    env['PORT'] = str(DEFAULT_PORT)
    env['APP_ORIGIN'] = url
    env['DATABASE_URL'] = 'postgres://arjungupta@127.0.0.1:5432/briefly_test'
    env['DB_SSL'] = 'false'
    env['GEMINI_GROUNDING_MODE'] = 'auto'
    env['GLOBAL_RPM_LIMIT'] = '20'
    env.setdefault('CRON_SECRET', 'e2e_test_cron_secret_123456')

    psql = '/opt/homebrew/opt/postgresql@16/bin/psql'
    subprocess.run(
        [
            psql,
            '-d',
            'briefly_test',
            '-c',
            'DROP TRIGGER IF EXISTS trg_prevent_user_hard_delete ON users; TRUNCATE ephemeral_gemini_files, generation_sessions, global_daily_usage, rpm_buckets, sessions, notes, summaries, daily_usage, users RESTART IDENTITY CASCADE; UPDATE account_counters SET lifetime_created = 0 WHERE id = 1; CREATE TRIGGER trg_prevent_user_hard_delete BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION prevent_user_hard_delete();',
        ],
        check=True,
        capture_output=True,
    )

    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        admin_env = tmp / '.env.admin'
        admin_env.write_text(
            f"DATABASE_URL={env['DATABASE_URL']}\nDB_SSL=false\n"
        )
        add1 = subprocess.run(
            ['pnpm', '--dir', str(CODE_DIR), 'admin:users', '--env', str(admin_env), 'add', 'audit@briefly.local', 'Audit User'],
            capture_output=True,
            text=True,
            check=True,
        )
        m1 = re.search(r'Temporary password \(one-time display\): (\S+)', add1.stdout)
        assert m1
        temp_pwd1 = m1.group(1)

        add2 = subprocess.run(
            ['pnpm', '--dir', str(CODE_DIR), 'admin:users', '--env', str(admin_env), 'add', 'locked@briefly.local', 'Locked User'],
            capture_output=True,
            text=True,
            check=True,
        )
        m2 = re.search(r'Temporary password \(one-time display\): (\S+)', add2.stdout)
        assert m2
        temp_pwd2 = m2.group(1)

        png_path = tmp / 'test-swatch.png'
        png_path.write_bytes(make_png_bytes())
        oversized_path = tmp / 'oversized.png'
        oversized_path.write_bytes(b'\x89PNG\r\n\x1a\n' + (b'\x00' * (4 * 1024 * 1024 + 4096)))

        server = subprocess.Popen(
            ['node', 'dist-server/index.js'],
            cwd=str(CODE_DIR),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )

        console_errors: list[str] = []
        server_500s: list[str] = []
        contrast_findings: dict[str, list[dict]] = {}
        touch_failures: dict[str, list[dict]] = {}

        try:
            wait_for_health(url)

            # 1. Verify production HTTP security & cache headers
            with urllib.request.urlopen(f'{url}/') as root_resp:
                headers = {k.lower(): v for k, v in root_resp.headers.items()}
                html = root_resp.read().decode('utf-8')
                assert headers.get('x-content-type-options') == 'nosniff', headers
                assert headers.get('x-frame-options') == 'SAMEORIGIN', headers
                assert "default-src 'self'" in headers.get('content-security-policy', ''), headers
                assert 'no-cache' in headers.get('cache-control', ''), headers
                m_js = re.search(r'src="(/assets/index-[^"]+\.js)"', html)
                assert m_js, 'Missing production JS asset tag in index.html'
            with urllib.request.urlopen(f'{url}{m_js.group(1)}') as js_resp:
                js_headers = {k.lower(): v for k, v in js_resp.headers.items()}
                assert 'immutable' in js_headers.get('cache-control', ''), js_headers
            try:
                urllib.request.urlopen(f'{url}/api/brand')
                raise AssertionError('Expected 401 on unauthenticated GET /api/brand')
            except urllib.error.HTTPError as e:
                assert e.code == 401

            def launch_chrome(pw):
                b = pw.chromium.launch(
                    channel='chrome',
                    args=['--disable-gpu', '--disable-dev-shm-usage'],
                )
                b.on('disconnected', lambda: None)
                return b

            with sync_playwright() as p:
                browser = launch_chrome(p)

                # 2. Desktop Light (1440x900) full journey + Keyboard + Edge States
                ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
                page = ctx.new_page()
                page.set_default_timeout(15000)
                page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                page.on('pageerror', lambda e: console_errors.append(f'PAGEERROR: {e}'))
                page.on('response', lambda r: server_500s.append(f'{r.status} {r.url}') if r.status >= 500 else None)

                page.goto(url, wait_until='networkidle')
                page.locator('.welcome-button').wait_for()
                page.wait_for_timeout(350)
                save_shot(page, shots_dir, 'desktop-light-welcome.png')
                record_contrast(page, 'desktop-light-welcome', contrast_findings)

                # Keyboard navigation into Login + Escape + wrong password + lockout check
                page.keyboard.press('Tab')
                page.locator('.welcome-button').click()
                page.locator('.modal').wait_for()
                page.wait_for_timeout(350)
                save_shot(page, shots_dir, 'desktop-light-login.png')
                record_contrast(page, 'desktop-light-login', contrast_findings)
                page.keyboard.press('Escape')
                page.locator('.modal').wait_for(state='detached')

                # Re-open login and test wrong credentials -> locked account
                page.locator('.welcome-button').click()
                page.get_by_label('Email address').fill('locked@briefly.local')
                for _ in range(5):
                    page.get_by_label('Password', exact=True).fill('WrongPassword123!')
                    page.get_by_role('button', name='Continue').click()
                    page.locator('.form-error').wait_for()
                locked_msg = page.locator('.form-error').inner_text()
                assert 'Too many failed' in locked_msg or 'Try again' in locked_msg, locked_msg

                # Login as audit user -> forced password change
                page.get_by_label('Email address').fill('audit@briefly.local')
                page.get_by_label('Password', exact=True).fill(temp_pwd1)
                page.get_by_role('button', name='Continue').click()
                page.get_by_text('Choose a new password').wait_for()

                # Check httpOnly cookie invariant: document.cookie cannot read briefly_session
                doc_cookies = page.evaluate('() => document.cookie')
                assert 'briefly_session' not in doc_cookies, doc_cookies

                page.get_by_label('New password', exact=True).fill('AuditStrongPass2026!')
                page.get_by_role('button', name='Set password').click()
                page.get_by_role('heading', name='Home').wait_for()
                time.sleep(0.3)

                # Create & save note (clean label lookup enabled by aria-hidden character counter!)
                page.locator('aside').get_by_role('button', name='Notes').click()
                page.get_by_role('button', name='New note').first.click()
                page.get_by_label('Title').fill('Design Parity Note')
                page.get_by_label('Note', exact=True).fill('Summarize attached swatch clearly for brand context.')
                page.get_by_role('button', name='Save note').click()
                page.get_by_role('heading', name='Design Parity Note').wait_for()
                save_shot(page, shots_dir, 'desktop-light-notes.png')
                record_contrast(page, 'desktop-light-notes', contrast_findings)

                # Cmd+K / Ctrl+K shortcut returns to Home and focuses search
                page.keyboard.press('Control+k')
                page.get_by_role('heading', name='Home').wait_for()
                page.wait_for_function('() => document.activeElement?.getAttribute("aria-label") === "Search summaries"')

                saved_cookies = ctx.cookies()
                ctx.close()
                browser.close()
                browser = launch_chrome(p)
                ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
                ctx.add_cookies(saved_cookies)
                page = ctx.new_page()
                page.set_default_timeout(15000)
                page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                page.on('pageerror', lambda e: console_errors.append(f'PAGEERROR: {e}'))
                page.goto(url, wait_until='networkidle')
                page.locator('.app-shell').wait_for()

                # Categories
                page.locator('aside').get_by_role('button', name='New summary').click()
                page.get_by_text('Choose a starting point.').wait_for()
                time.sleep(0.35)
                save_shot(page, shots_dir, 'desktop-light-categories.png')
                record_contrast(page, 'desktop-light-categories', contrast_findings)

                # Composer + Edge states (no source, abort stop, offline, generic error)
                page.locator('.category-card', has_text='Competition').click()
                page.locator('#prompt').wait_for()
                time.sleep(0.3)
                save_shot(page, shots_dir, 'desktop-light-composer.png')
                record_contrast(page, 'desktop-light-composer', contrast_findings)

                # Test > 4 MB Vercel Hobby upload limit keeps prompt
                page.locator('#prompt').fill('Preserve this prompt across error states.')
                page.locator('input[type="file"][accept*="image/png"]').set_input_files(str(oversized_path))
                page.locator('.attachment-error').get_by_text('exceeds the 4 MB file limit.').wait_for()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Test Free Tier GEMINI_GROUNDING_MODE=auto fallback (no crash, honest notice, prompt kept)
                page.route(
                    '**/api/summaries/generate',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'generationSessionId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                            'mode': 'research',
                            'result': {
                                'title': 'Grounding Fallback Summary',
                                'lede': 'Generated cleanly from your prompt and context without live web search.',
                                'shortVersion': 'Global smartphone component pricing remained balanced through Q3 as memory suppliers adjusted wafer starts across key Asian fabs while handset makers prioritized mid-tier 5G battery upgrades, faster wired charging speeds, and regional supply-chain diversification across Indian manufacturing clusters ahead of festive retail launches.',
                                'keyPoints': [{'lead': 'Input context.', 'body': 'Summarised from your request.'}],
                                'whyItMatters': 'Ensures uninterrupted workflows on free-tier quota.',
                                'dateRangeUsed': '7 days',
                                'readTime': '1 min read',
                                'noRecentNews': False,
                                'noReliableSources': False,
                                'groundingNotice': 'Live web search is unavailable on the current quota. Summary generated from your inputs and notes only.',
                                'sources': [],
                                'searchSuggestionsHtml': None,
                            },
                            'dailyQuota': {'used': 1, 'limit': 10},
                        }),
                    ),
                )
                page.get_by_role('button', name='Create summary').click()
                page.locator('.result-content h1').wait_for(timeout=15000)
                page.locator('.grounding-notice').get_by_text('Live web search is unavailable').wait_for()
                page.locator('.sources-panel').get_by_text('No reliable sources found').wait_for()
                page.unroute_all()
                page.locator('.result-main .back-link').click()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Test Abort / Stop button preserves prompt
                held_routes = []
                page.route('**/api/summaries/generate', lambda r: held_routes.append(r))
                page.get_by_role('button', name='Create summary').click()
                page.get_by_role('button', name='Stop generating').wait_for()
                page.get_by_role('button', name='Stop generating').click()
                page.get_by_text('Search stopped. Your text is still here.').wait_for()
                page.unroute_all()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Test Daily Limit (429) state preserves prompt
                page.route('**/api/summaries/generate', lambda r: r.fulfill(status=429, content_type='application/json', body='{"error":{"code":"DAILY_LIMIT_REACHED","message":"Daily limit reached"}}'))
                page.get_by_role('button', name='Create summary').click()
                page.get_by_role('heading', name='Daily limit reached').wait_for()
                page.unroute_all()
                page.get_by_role('button', name='Back to composer').click()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Test Offline error state preserves prompt
                ctx.set_offline(True)
                page.get_by_role('button', name='Create summary').click()
                page.get_by_role('heading', name='You’re offline').wait_for()
                ctx.set_offline(False)
                page.get_by_role('button', name='Retry').wait_for()
                page.locator('.back-link').click()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Test Session expiry (mocked 401) -> prompt preserved, Re-login returns to Composer cleanly!
                page.route('**/api/summaries/generate', lambda r: r.fulfill(status=401, content_type='application/json', body='{"error":{"code":"UNAUTHORIZED","message":"Expired"}}'))
                page.get_by_role('button', name='Create summary').click()
                page.get_by_role('heading', name='Your session has expired').wait_for()
                page.unroute_all()
                page.locator('.result-error').get_by_role('button', name='Log in').click()
                page.get_by_label('Email address').fill('audit@briefly.local')
                page.get_by_label('Password', exact=True).fill('AuditStrongPass2026!')
                page.get_by_role('button', name='Continue').click()
                page.locator('#prompt').wait_for()
                assert page.locator('#prompt').input_value() == 'Preserve this prompt across error states.'

                # Refresh Chrome process before Live Free Tier image upload so Chrome 156 stays under its 31s window
                saved_cookies = ctx.cookies()
                ctx.close()
                browser.close()
                browser = launch_chrome(p)
                ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
                ctx.add_cookies(saved_cookies)
                page = ctx.new_page()
                page.set_default_timeout(15000)
                page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                page.on('pageerror', lambda e: console_errors.append(f'PAGEERROR: {e}'))
                page.goto(url, wait_until='networkidle')
                page.locator('.app-shell').wait_for()
                page.locator('aside').get_by_role('button', name='New summary').click()
                page.locator('.category-card', has_text='Competition').click()
                page.locator('#prompt').fill('Preserve this prompt across error states.')

                # Uploaded image + note -> Result -> real Postgres Save -> Deleted(30d) check (sidebar persists!)
                page.get_by_role('button', name='Import note').click()
                page.get_by_text('All notes').click()
                page.locator('.picker-note-row label', has_text='Design Parity Note').click()
                page.get_by_role('button', name='Import selected (1)').click()
                page.locator('input[type="file"][accept*="image/png"]').set_input_files(str(png_path))
                page.route(
                    '**/api/summaries/generate',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'generationSessionId': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                            'mode': 'research',
                            'result': {
                                'title': 'Uploaded Coral Swatch Analysis',
                                'lede': 'Reviewed the uploaded swatch image alongside your competition note.',
                                'shortVersion': 'The attached hardware finish swatch highlights a warm coral matte casing aimed at mid-range mobile buyers prioritizing tactile grip and smudge resistance. Paired with the competition note, the palette contrasts sharply against monochrome flagship finishes while keeping component coating costs flat across volume production lines this quarter.',
                                'keyPoints': [{'lead': 'Swatch finish.', 'body': 'Warm matte coral tone with low-glare texture.'}],
                                'whyItMatters': 'Differentiates upcoming regional launches without tooling cost increases.',
                                'dateRangeUsed': '7 days',
                                'readTime': '1 min read',
                                'noRecentNews': False,
                                'noReliableSources': False,
                                'groundingNotice': None,
                                'sources': [],
                                'searchSuggestionsHtml': None,
                            },
                            'dailyQuota': {'used': 2, 'limit': 10},
                        }),
                    ),
                )
                page.get_by_role('button', name='Create summary').click()
                page.locator('.result-content h1').wait_for(timeout=15000)
                page.unroute_all()
                page.locator('.sources-panel').get_by_text('Summarised from your uploaded files').wait_for()
                time.sleep(0.3)
                save_shot(page, shots_dir, 'desktop-light-result.png')
                record_contrast(page, 'desktop-light-result', contrast_findings)

                page.get_by_role('button', name='Save', exact=True).click()
                page.get_by_role('button', name='Saved').wait_for()

                # Go to Home -> capture light home + verify Deleted(30d) keeps sidebar RECENT SUMMARIES intact!
                page.locator('aside').get_by_role('button', name='Home').click()
                page.locator('.summary-row').first.wait_for()
                page.wait_for_timeout(350)
                save_shot(page, shots_dir, 'desktop-light-home.png')
                record_contrast(page, 'desktop-light-home', contrast_findings)

                # Switch dropdown to Deleted (30d) and verify sidebar still shows recent active summary
                view_select = page.locator('.filters select').last
                view_select.select_option('Deleted (30d)')
                page.get_by_role('heading', name='Recently deleted').wait_for()
                assert page.locator('.sidebar .history-link').count() >= 1, 'Sidebar recent summaries blanked out!'
                view_select.select_option('Saved')

                # Refresh Chrome process between Desktop Light and Desktop Dark
                saved_cookies = ctx.cookies()
                ctx.close()
                browser.close()
                browser = launch_chrome(p)
                ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
                ctx.add_cookies(saved_cookies)
                page = ctx.new_page()
                page.set_default_timeout(15000)
                page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                page.on('pageerror', lambda e: console_errors.append(f'PAGEERROR: {e}'))
                page.goto(url, wait_until='networkidle')
                page.locator('.app-shell').wait_for()

                # Profile -> Light & Dark
                page.locator('aside').get_by_role('button', name='Audit User').click()
                page.get_by_role('heading', name='Profile').wait_for()
                save_shot(page, shots_dir, 'desktop-light-profile.png')
                record_contrast(page, 'desktop-light-profile', contrast_findings)

                page.get_by_role('button', name='Appearance').click()
                page.locator('.app.dark-theme').wait_for()
                time.sleep(0.3)
                save_shot(page, shots_dir, 'desktop-dark-profile.png')
                record_contrast(page, 'desktop-dark-profile', contrast_findings)

                # Capture remaining Dark desktop screens
                page.locator('aside').get_by_role('button', name='Notes').click()
                save_shot(page, shots_dir, 'desktop-dark-notes.png')
                record_contrast(page, 'desktop-dark-notes', contrast_findings)

                page.locator('aside').get_by_role('button', name='Home').click()
                page.locator('.summary-row').first.wait_for()
                time.sleep(0.35)
                save_shot(page, shots_dir, 'desktop-dark-home.png')
                record_contrast(page, 'desktop-dark-home', contrast_findings)

                page.locator('.summary-row .summary-main').first.click()
                page.locator('.result-content h1').wait_for()
                page.locator('.sources-panel').get_by_text('Regenerate for current sources').wait_for()
                time.sleep(0.3)
                save_shot(page, shots_dir, 'desktop-dark-result.png')
                record_contrast(page, 'desktop-dark-result', contrast_findings)

                page.locator('aside').get_by_role('button', name='New summary').click()
                time.sleep(0.3)
                save_shot(page, shots_dir, 'desktop-dark-categories.png')
                record_contrast(page, 'desktop-dark-categories', contrast_findings)

                page.locator('.category-card', has_text='Brand').click()
                page.locator('#prompt').wait_for()
                page.wait_for_timeout(300)
                save_shot(page, shots_dir, 'desktop-dark-composer.png')
                record_contrast(page, 'desktop-dark-composer', contrast_findings)

                # Desktop Dark (1440x900) Brand News Discovery + One-Click Summarise Handoff
                page.locator('#prompt').fill('Lava')
                page.locator('.mode-pill').get_by_text('Research').wait_for()
                disc_requests = []
                def handle_desktop_discovery(route):
                    body = json.loads(route.request.post_data or '{}')
                    disc_requests.append(body)
                    if body.get('mode') == 'link_brief':
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '33333333-3333-4333-8333-333333333333',
                                'mode': 'link_brief',
                                'batchId': '33333333-3333-4333-8333-333333333333',
                                'items': [
                                    {
                                        'itemId': 'handoff-1',
                                        'status': 'ok',
                                        'url': 'https://indianexpress.com/article/lava-5g-launch',
                                        'headline': 'Lava Launches Budget 5G Phone in India Under Rs 15,000',
                                        'description': 'Lava launched a new 5G smartphone in India priced under Rs 15,000, adding a 120Hz display, Dimensity chipset, 5,000mAh battery, and clean Android 15 software for retail buyers across Tier-2 and Tier-3 offline stores.',
                                        'plainText': 'Lava Launches Budget 5G Phone in India Under Rs 15,000\n\nhttps://indianexpress.com/article/lava-5g-launch\n\nLava launched a new 5G smartphone in India priced under Rs 15,000, adding a 120Hz display, Dimensity chipset, 5,000mAh battery, and clean Android 15 software for retail buyers across Tier-2 and Tier-3 offline stores.',
                                        'attempts': 1,
                                    }
                                ],
                                'plainText': 'Lava Launches Budget 5G Phone in India Under Rs 15,000\n\nhttps://indianexpress.com/article/lava-5g-launch\n\nLava launched a new 5G smartphone in India priced under Rs 15,000, adding a 120Hz display, Dimensity chipset, 5,000mAh battery, and clean Android 15 software for retail buyers across Tier-2 and Tier-3 offline stores.',
                                'dailyQuota': {'used': 2, 'limit': 10},
                            }),
                        )
                    else:
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '44444444-4444-4444-8444-444444444444',
                                'mode': 'discovery',
                                'result': {
                                    'title': 'Lava India News Discovery',
                                    'lede': 'Recent smartphone launches and retail updates for Lava.',
                                    'shortVersion': 'Lava expanded its budget 5G smartphone range in India this week with new sub-Rs 15,000 models and wider offline distributor coverage across regional retail markets, positioning clean Android updates as a differentiator.',
                                    'keyPoints': [{'lead': 'New 5G SKU.', 'body': 'Targeted at budget buyers.'}],
                                    'whyItMatters': 'Strengthens domestic 5G market presence.',
                                    'dateRangeUsed': '7 days',
                                    'readTime': '2 min read',
                                    'noRecentNews': False,
                                    'noReliableSources': False,
                                    'discoveredStories': [
                                        {
                                            'id': 'story-1',
                                            'headline': 'Lava Launches Budget 5G Phone in India Under Rs 15,000',
                                            'details': 'Lava unveiled a new 5G model with clean Android 15 and offline retail availability.',
                                            'publishedDate': '15 Dec 2026',
                                            'url': 'https://indianexpress.com/article/lava-5g-launch',
                                            'publisher': 'indianexpress.com',
                                            'sourceTitle': 'Indian Express',
                                        },
                                        {
                                            'id': 'story-2',
                                            'headline': 'Lava Expands North India Retail Distribution',
                                            'details': 'Distributor network grows across Tier-2 smartphone markets.',
                                            'url': 'https://livemint.com/tech/lava-retail',
                                            'publisher': 'livemint.com',
                                            'sourceTitle': 'Mint',
                                        },
                                    ],
                                    'sources': [
                                        {'title': 'Indian Express', 'url': 'https://indianexpress.com/article/lava-5g-launch', 'publisher': 'indianexpress.com'},
                                        {'title': 'Mint', 'url': 'https://livemint.com/tech/lava-retail', 'publisher': 'livemint.com'},
                                    ],
                                    'searchSuggestionsHtml': '<div class="search-chip"><a href="https://google.com/search?q=Lava+5G">Lava 5G</a></div>',
                                },
                                'dailyQuota': {'used': 1, 'limit': 10},
                            }),
                        )
                page.route('**/api/summaries/generate', handle_desktop_discovery)
                page.get_by_role('button', name='Create summary').click()
                page.locator('.discovery-card h3', has_text='Lava Launches Budget 5G Phone in India Under Rs 15,000').wait_for()
                page.locator('.sources-panel .search-suggestions-frame').wait_for()
                assert disc_requests[0].get('mode') == 'discovery', disc_requests
                record_contrast(page, 'desktop-dark-discovery', contrast_findings)
                save_shot(page, shots_dir, 'desktop-dark-discovery.png')

                page.locator('.discovery-card').first.get_by_role('button', name='Summarise').click()
                page.locator('.link-brief-card h2', has_text='Lava Launches Budget 5G Phone in India Under Rs 15,000').wait_for()
                assert disc_requests[1].get('mode') == 'link_brief'
                assert disc_requests[1].get('links') == ['https://indianexpress.com/article/lava-5g-launch']
                record_contrast(page, 'desktop-dark-discovery-handoff', contrast_findings)
                page.unroute_all()

                saved_cookies = ctx.cookies()
                ctx.close()
                browser.close()

                # 3. Mobile 390x844 (Dark & Light) + 360px overflow + 44px Touch Targets
                browser = launch_chrome(p)
                m_ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
                m_ctx.add_cookies(saved_cookies)
                mp = m_ctx.new_page()
                mp.set_default_timeout(15000)
                mp.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                mp.on('crash', lambda: console_errors.append('PAGECRASH: mobile'))
                mp.goto(url, wait_until='networkidle')
                mp.get_by_role('heading', name='Home').wait_for()
                mp.wait_for_timeout(350)
                assert_no_horizontal_overflow(mp, 'mobile-dark-home')
                save_shot(mp, shots_dir, 'mobile-dark-home.png')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-dark-home'] = t

                mp.locator('.mobile-nav').get_by_role('button', name='New').click()
                mp.locator('.category-card', has_text='Brand').click()
                mp.locator('#prompt').wait_for()
                mp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mp, 'mobile-dark-composer')
                save_shot(mp, shots_dir, 'mobile-dark-composer.png')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-dark-composer'] = t

                print('[e2e] starting mobile dark notes', flush=True)
                mp.locator('.mobile-nav').get_by_role('button', name='Notes').click()
                mp.get_by_role('heading', name='Design Parity Note').wait_for()
                mp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mp, 'mobile-dark-notes')
                save_shot(mp, shots_dir, 'mobile-dark-notes.png')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-dark-notes'] = t

                print('[e2e] starting mobile dark result', flush=True)
                mp.locator('.mobile-nav').get_by_role('button', name='Home').click()
                mp.locator('.summary-row .summary-main').first.click()
                mp.locator('.result-content h1').wait_for()
                mp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mp, 'mobile-dark-result')
                save_shot(mp, shots_dir, 'mobile-dark-result.png')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-dark-result'] = t

                mp.get_by_label('Open profile').click()
                mp.get_by_role('heading', name='Profile').wait_for()
                mp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mp, 'mobile-dark-profile')
                save_shot(mp, shots_dir, 'mobile-dark-profile.png')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-dark-profile'] = t

                # Switch back to Light on Mobile and verify 360px too
                mp.get_by_role('button', name='Appearance').click()
                mp.locator('.app:not(.dark-theme)').wait_for()
                mp.wait_for_timeout(250)
                save_shot(mp, shots_dir, 'mobile-light-profile.png')
                mp.set_viewport_size({'width': 360, 'height': 740})
                assert_no_horizontal_overflow(mp, 'mobile-360-profile')
                mp.set_viewport_size({'width': 390, 'height': 844})

                mp.locator('.mobile-nav').get_by_role('button', name='Notes').click()
                mp.get_by_role('heading', name='Design Parity Note').wait_for()
                mp.wait_for_timeout(300)
                save_shot(mp, shots_dir, 'mobile-light-notes.png')

                mp.locator('.mobile-nav').get_by_role('button', name='Home').click()
                mp.locator('.summary-row').first.wait_for()
                mp.wait_for_timeout(350)
                save_shot(mp, shots_dir, 'mobile-light-home.png')
                mp.locator('.summary-row .summary-main').first.click()
                mp.locator('.result-content h1').wait_for()
                mp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mp, 'mobile-light-result')
                save_shot(mp, shots_dir, 'mobile-light-result.png')

                mp.locator('.mobile-nav').get_by_role('button', name='New').click()
                mp.wait_for_timeout(300)
                save_shot(mp, shots_dir, 'mobile-light-categories.png')
                mp.locator('.category-card', has_text='Industry').click()
                mp.locator('#prompt').wait_for()
                mp.wait_for_timeout(300)
                save_shot(mp, shots_dir, 'mobile-light-composer.png')
                mp.set_viewport_size({'width': 360, 'height': 740})
                assert_no_horizontal_overflow(mp, 'mobile-360-composer')
                mp.set_viewport_size({'width': 390, 'height': 844})
                m_ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
                # Link Brief Mode E2E on Mobile (390x844): 2 numbered URLs, partial failure, Retry, Paste, PDF, Copy, Save
                pdf_tmp = tmp / 'fallback-article.pdf'
                pdf_tmp.write_bytes(b'%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
                mp.locator('#prompt').fill('1) https://ok-brief.example.com/story\n2) https://paywall-brief.example.com/story?ref=1')
                mp.locator('.mode-pill').get_by_text('Link Brief · 2 links').wait_for()
                assert not mp.get_by_role('button', name='Create summary').is_disabled()

                # Mobile Personalise bottom sheet check (390x844)
                mp.get_by_role('button', name='Personalise').click()
                mp.locator('.personalise-popover').wait_for()
                assert_no_horizontal_overflow(mp, 'mobile-light-personalise')
                mp.locator('.personalise-popover').get_by_role('button', name='Close personalise options').click()
                mp.locator('.personalise-popover').wait_for(state='detached')

                mp.route(
                    '**/api/summaries/generate',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'generationSessionId': '11111111-1111-4111-8111-111111111111',
                            'mode': 'link_brief',
                            'batchId': '11111111-1111-4111-8111-111111111111',
                            'items': [
                                {
                                    'itemId': 'item-1',
                                    'status': 'ok',
                                    'url': 'https://ok-brief.example.com/story',
                                    'headline': 'India Electronics Exports Climb 44% in H1 FY27',
                                    'description': 'India shipped $31.97 billion in electronics during H1 FY27, led by non-smartphone components.',
                                    'plainText': 'India Electronics Exports Climb 44% in H1 FY27\n\nhttps://ok-brief.example.com/story\n\nIndia shipped $31.97 billion in electronics during H1 FY27, led by non-smartphone components.',
                                    'attempts': 1,
                                },
                                {
                                    'itemId': 'item-2',
                                    'status': 'unable_to_process',
                                    'url': 'https://paywall-brief.example.com/story?ref=1',
                                    'reason': 'Paywall blocked article text',
                                    'message': 'UNABLE TO PROCESS: Paywall blocked article text. Please paste the article text.',
                                    'attempts': 3,
                                },
                            ],
                            'plainText': 'India Electronics Exports Climb 44% in H1 FY27\n\nhttps://ok-brief.example.com/story\n\nIndia shipped $31.97 billion in electronics during H1 FY27, led by non-smartphone components.',
                            'dailyQuota': {'used': 2, 'limit': 10},
                        }),
                    ),
                )
                mp.get_by_role('button', name='Create summary').click()
                mp.locator('.link-brief-card h2', has_text='India Electronics Exports Climb 44% in H1 FY27').wait_for()
                mp.locator('.link-brief-error').get_by_text('UNABLE TO PROCESS: Paywall blocked article text. Please paste the article text.').wait_for()
                mp.unroute_all()
                assert_no_horizontal_overflow(mp, 'mobile-light-link-brief')
                t = mp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-light-link-brief'] = t

                # Per-item plain-text Copy check
                mp.locator('.link-brief-card-actions button').first.click()
                copied_single = mp.evaluate('() => navigator.clipboard.readText()')
                assert copied_single == (
                    'India Electronics Exports Climb 44% in H1 FY27\n\n'
                    'https://ok-brief.example.com/story\n\n'
                    'India shipped $31.97 billion in electronics during H1 FY27, led by non-smartphone components.'
                ), copied_single

                # Retry link keeps failed state cleanly if still paywalled, then Paste text replaces only item #2
                mp.route(
                    '**/api/briefs/retry-url',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'item': {
                                'itemId': 'item-2',
                                'status': 'unable_to_process',
                                'url': 'https://paywall-brief.example.com/story?ref=1',
                                'reason': 'Still paywalled',
                                'message': 'UNABLE TO PROCESS: Still paywalled. Please paste the article text.',
                                'attempts': 3,
                            },
                            'dailyQuota': {'used': 3, 'limit': 10},
                        }),
                    ),
                )
                mp.get_by_role('button', name='Retry link').click()
                mp.locator('.link-brief-error').get_by_text('UNABLE TO PROCESS: Still paywalled. Please paste the article text.').wait_for()
                mp.unroute_all()

                # First test PDF upload failure -> still failed or resolves; let's verify PDF upload fallback endpoint works cleanly!
                mp.route(
                    '**/api/briefs/fallback',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'item': {
                                'itemId': 'item-2',
                                'status': 'ok',
                                'url': 'https://paywall-brief.example.com/story?ref=1',
                                'headline': 'OSAT Packaging Output Triples in Gujarat',
                                'description': 'Gujarat assembly lines tripled daily output to 1.2 million units.',
                                'plainText': 'OSAT Packaging Output Triples in Gujarat\n\nhttps://paywall-brief.example.com/story?ref=1\n\nGujarat assembly lines tripled daily output to 1.2 million units.',
                                'attempts': 1,
                            },
                            'dailyQuota': {'used': 4, 'limit': 10},
                        }),
                    ),
                )
                # Test pasted article text button replaces only failed item #2
                mp.locator('.link-brief-paste').fill('Gujarat assembly lines tripled daily output to 1.2 million units.')
                mp.get_by_role('button', name='Generate brief').click()
                mp.locator('.link-brief-card h2', has_text='OSAT Packaging Output Triples in Gujarat').wait_for()
                mp.unroute_all()

                # Copy all checks multi-item plain-text concatenation
                mp.get_by_role('button', name='Copy all').click()
                copied_all = mp.evaluate('() => navigator.clipboard.readText()')
                assert 'https://ok-brief.example.com/story' in copied_all
                assert 'https://paywall-brief.example.com/story?ref=1' in copied_all
                assert '\n\n' in copied_all

                # Save Link Brief batch to Postgres -> reopen from Home verifies persisted URLs
                mp.get_by_role('button', name='Save', exact=True).click()
                mp.get_by_role('button', name='Saved').wait_for()
                mp.locator('.mobile-nav').get_by_role('button', name='Home').click()
                mp.locator('.summary-row', has_text='India Electronics Exports Climb 44% in H1 FY27').first.click()
                mp.locator('.link-brief-card a', has_text='https://paywall-brief.example.com/story?ref=1').wait_for()
                m_ctx.close()
                browser.close()

                # Desktop Link Brief + PDF Upload verification
                browser = launch_chrome(p)
                lb_ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
                lb_ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
                lb_ctx.add_cookies(saved_cookies)
                lb_page = lb_ctx.new_page()
                lb_page.set_default_timeout(15000)
                lb_page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                lb_page.goto(url)
                lb_page.locator('.app-shell').wait_for()
                lb_page.locator('aside').get_by_role('button', name='New summary').click()
                lb_page.locator('.category-grid').wait_for()
                svg_check = lb_page.evaluate("""() => {
                    const svgs = Array.from(document.querySelectorAll('.category-card .category-icon svg'));
                    const paths = svgs.map(s => s.innerHTML);
                    const boxes = svgs.map(s => s.getBoundingClientRect());
                    return {
                        count: svgs.length,
                        uniqueCount: new Set(paths).size,
                        allSized: boxes.every(b => b.width >= 20 && b.height >= 20),
                    };
                }""")
                assert svg_check == {'count': 4, 'uniqueCount': 4, 'allSized': True}, svg_check

                lb_page.locator('.category-card', has_text='Competition').click()
                lb_page.locator('#prompt').fill('https://pdf-fallback.example.com/hmd')
                lb_page.locator('.mode-pill').get_by_text('Link Brief · 1 link').wait_for()
                assert not lb_page.get_by_role('button', name='Create summary').is_disabled()

                # Desktop Personalise popover -> active badge -> Reset -> custom selection -> verify payload
                lb_page.get_by_role('button', name='Personalise').click()
                lb_page.locator('.personalise-popover').wait_for()
                lb_page.locator('.personalise-popover').get_by_role('button', name='Business & Market Impact').click()
                lb_page.locator('.personalise-popover').get_by_role('button', name='Executive Direct').click()
                lb_page.get_by_role('button', name='Personalise (2)').wait_for()
                lb_page.locator('.personalise-popover').get_by_role('button', name='Reset').click()
                lb_page.get_by_role('button', name='Personalise', exact=True).wait_for()
                lb_page.locator('.personalise-popover').get_by_role('button', name='Product & Specs').click()
                lb_page.locator('#composer-steering').fill('Lead with battery specs.')
                lb_page.locator('.personalise-popover').get_by_role('button', name='Done').click()
                lb_page.get_by_role('button', name='Personalise (2)').wait_for()

                captured_payload = {}
                def handle_lb_generate(route):
                    captured_payload['body'] = json.loads(route.request.post_data or '{}')
                    route.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'generationSessionId': '22222222-2222-4222-8222-222222222222',
                            'mode': 'link_brief',
                            'batchId': '22222222-2222-4222-8222-222222222222',
                            'personalise': captured_payload['body'].get('personalise'),
                            'items': [
                                {
                                    'itemId': 'item-pdf',
                                    'status': 'unable_to_process',
                                    'url': 'https://pdf-fallback.example.com/hmd',
                                    'reason': 'Blocked crawler',
                                    'message': 'UNABLE TO PROCESS: Blocked crawler. Please paste the article text.',
                                    'attempts': 3,
                                },
                            ],
                            'plainText': '',
                            'dailyQuota': {'used': 5, 'limit': 10},
                        }),
                    )
                lb_page.route('**/api/summaries/generate', handle_lb_generate)
                lb_page.get_by_role('button', name='Create summary').click()
                lb_page.locator('.link-brief-error').wait_for()
                assert captured_payload['body'].get('personalise') == {
                    'focus': 'Product & Specs',
                    'tone': 'Neutral Editorial',
                    'audience': 'PR & Comms Team',
                    'steering': 'Lead with battery specs.',
                }, captured_payload
                lb_page.locator('.personalise-tag').get_by_text('Product & Specs').wait_for()
                lb_page.unroute_all()
                lb_page.route(
                    '**/api/briefs/fallback',
                    lambda r: r.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'item': {
                                'itemId': 'item-pdf',
                                'status': 'ok',
                                'url': 'https://pdf-fallback.example.com/hmd',
                                'headline': 'HMD Solo 2 Renders Surface Online',
                                'description': 'HMD appears set to debut Solo 2 in a black colourway with an LED ring flash.',
                                'plainText': 'HMD Solo 2 Renders Surface Online\n\nhttps://pdf-fallback.example.com/hmd\n\nHMD appears set to debut Solo 2 in a black colourway with an LED ring flash.',
                                'attempts': 1,
                            },
                            'dailyQuota': {'used': 6, 'limit': 10},
                        }),
                    ),
                )
                lb_page.locator('.link-brief-upload input[type="file"]').set_input_files(str(pdf_tmp))
                lb_page.locator('.link-brief-card h2', has_text='HMD Solo 2 Renders Surface Online').wait_for()
                lb_page.unroute_all()
                lb_ctx.close()

                # Mobile Light (390x844) Discovery: cards + multi-select Summarise + Free-Tier unavailable + Try 30 days
                md_ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
                md_ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
                md_ctx.add_cookies(saved_cookies)
                mdp = md_ctx.new_page()
                mdp.set_default_timeout(15000)
                mdp.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
                mdp.on('pageerror', lambda e: console_errors.append(f'PAGEERROR: {e}'))
                mdp.goto(url, wait_until='networkidle')
                mdp.locator('.mobile-nav').get_by_role('button', name='New').click()
                mdp.locator('.category-card', has_text='Brand').click()
                mdp.locator('#prompt').fill('Lava')

                md_requests = []
                def handle_mobile_discovery(route):
                    body = json.loads(route.request.post_data or '{}')
                    md_requests.append(body)
                    if body.get('mode') == 'link_brief':
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '55555555-5555-4555-8555-555555555555',
                                'mode': 'link_brief',
                                'batchId': '55555555-5555-4555-8555-555555555555',
                                'items': [
                                    {
                                        'itemId': 'm-1',
                                        'status': 'ok',
                                        'url': 'https://indianexpress.com/article/lava-5g-launch',
                                        'headline': 'Lava Launches 5G Phone Under Rs 15,000',
                                        'description': 'Lava launched a 5G handset priced under Rs 15,000 across retail stores in India.',
                                        'plainText': 'Lava Launches 5G Phone Under Rs 15,000\n\nhttps://indianexpress.com/article/lava-5g-launch\n\nLava launched a 5G handset priced under Rs 15,000 across retail stores in India.',
                                        'attempts': 1,
                                    },
                                ],
                                'plainText': 'Lava Launches 5G Phone Under Rs 15,000\n\nhttps://indianexpress.com/article/lava-5g-launch\n\nLava launched a 5G handset priced under Rs 15,000 across retail stores in India.',
                                'dailyQuota': {'used': 2, 'limit': 10},
                            }),
                        )
                    elif len(md_requests) == 1:
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '66666666-6666-4666-8666-666666666666',
                                'mode': 'discovery',
                                'result': {
                                    'title': 'Lava India Coverage',
                                    'lede': 'Verified stories for Lava.',
                                    'shortVersion': 'Lava expanded budget 5G models in India with retail partnerships across key regional markets.',
                                    'keyPoints': [],
                                    'whyItMatters': 'Sustains budget 5G presence.',
                                    'dateRangeUsed': '7 days',
                                    'readTime': '1 min read',
                                    'noRecentNews': False,
                                    'noReliableSources': False,
                                    'discoveredStories': [
                                        {
                                            'id': 'ms-1',
                                            'headline': 'Lava Launches 5G Phone Under Rs 15,000',
                                            'details': 'New budget 5G phone goes on sale in India.',
                                            'publishedDate': '15 Dec 2026',
                                            'url': 'https://indianexpress.com/article/lava-5g-launch',
                                            'publisher': 'indianexpress.com',
                                        },
                                    ],
                                    'sources': [{'title': 'Indian Express', 'url': 'https://indianexpress.com/article/lava-5g-launch', 'publisher': 'indianexpress.com'}],
                                    'searchSuggestionsHtml': '<div class="search-chip"><a href="https://google.com/search?q=Lava">Lava</a></div>',
                                },
                                'dailyQuota': {'used': 1, 'limit': 10},
                            }),
                        )
                    elif len(md_requests) == 3:
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '77777777-7777-4777-8777-777777777777',
                                'mode': 'discovery',
                                'result': {
                                    'title': 'Live news discovery unavailable',
                                    'lede': 'Live web search is unavailable on the current Free Tier key or quota.',
                                    'shortVersion': 'Live web news discovery could not run under the current Free Tier quota.',
                                    'keyPoints': [],
                                    'whyItMatters': 'Paste article links directly into Link Brief Mode.',
                                    'dateRangeUsed': '7 days',
                                    'readTime': '1 min read',
                                    'noRecentNews': False,
                                    'noReliableSources': False,
                                    'discoveryUnavailable': True,
                                    'discoveredStories': [],
                                    'groundingNotice': 'Live web news discovery is unavailable on the current Free Tier key or quota. Paste article links directly into Link Brief Mode to generate briefs.',
                                    'sources': [],
                                    'searchSuggestionsHtml': None,
                                },
                                'dailyQuota': {'used': 1, 'limit': 10},
                            }),
                        )
                    else:
                        route.fulfill(
                            status=200,
                            content_type='application/json',
                            body=json.dumps({
                                'generationSessionId': '88888888-8888-4888-8888-888888888888',
                                'mode': 'discovery',
                                'result': {
                                    'title': 'Lava query',
                                    'lede': 'No verified stories found.',
                                    'shortVersion': 'No verified news links matched this query.',
                                    'keyPoints': [],
                                    'whyItMatters': 'Try a wider window.',
                                    'dateRangeUsed': body.get('dateRange', '7 days'),
                                    'readTime': '1 min read',
                                    'noRecentNews': False,
                                    'noReliableSources': True,
                                    'discoveredStories': [],
                                    'sources': [],
                                    'searchSuggestionsHtml': None,
                                },
                                'dailyQuota': {'used': 2, 'limit': 10},
                            }),
                        )

                mdp.route('**/api/summaries/generate', handle_mobile_discovery)
                mdp.get_by_role('button', name='Create summary').click()
                mdp.locator('.discovery-card h3', has_text='Lava Launches 5G Phone Under Rs 15,000').wait_for()
                assert_no_horizontal_overflow(mdp, 'mobile-light-discovery')
                record_contrast(mdp, 'mobile-light-discovery', contrast_findings)
                t = mdp.evaluate(TOUCH_TARGET_SCRIPT)
                if t:
                    touch_failures['mobile-light-discovery'] = t

                # Select story -> Summarise selected (1) -> Link Brief Copy
                mdp.locator('.discovery-select input[type="checkbox"]').first.check()
                mdp.get_by_role('button', name='Summarise selected (1)').click()
                mdp.locator('.link-brief-card h2', has_text='Lava Launches 5G Phone Under Rs 15,000').wait_for()
                mdp.locator('.link-brief-card-actions button').first.click()
                copied_disc = mdp.evaluate('() => navigator.clipboard.readText()')
                assert 'https://indianexpress.com/article/lava-5g-launch' in copied_disc

                # Free-Tier unavailable notice + Paste article links cue
                mdp.locator('.result-main .back-link').click()
                mdp.locator('#prompt').fill('Lava')
                mdp.get_by_role('button', name='Create summary').click()
                mdp.get_by_role('heading', name='Live web discovery unavailable').wait_for()
                mdp.get_by_role('button', name='Retry').wait_for()
                mdp.get_by_role('button', name='Paste article links').click()
                mdp.locator('#attachment-url').wait_for()

                # Empty chunks -> No reliable sources found + Try 30 days widens dateRange
                mdp.get_by_role('button', name='Close link field').click()
                mdp.get_by_role('button', name='Create summary').click()
                mdp.get_by_role('heading', name='No reliable sources found').wait_for()
                mdp.get_by_role('button', name='Try 30 days').click()
                mdp.get_by_role('heading', name='No reliable sources found').wait_for()
                assert md_requests[-1].get('dateRange') == '30 days', md_requests
                mdp.unroute_all()
                md_ctx.close()

                # Mobile Welcome & Login check
                mw_ctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
                mwp = mw_ctx.new_page()
                mwp.goto(url, wait_until='networkidle')
                mwp.locator('.welcome-button').wait_for()
                mwp.wait_for_timeout(300)
                assert_no_horizontal_overflow(mwp, 'mobile-light-welcome')
                save_shot(mwp, shots_dir, 'mobile-light-welcome.png')
                mwp.locator('.welcome-button').click()
                mwp.locator('.modal').wait_for()
                mwp.wait_for_timeout(350)
                assert_no_horizontal_overflow(mwp, 'mobile-light-login')
                save_shot(mwp, shots_dir, 'mobile-light-login.png')
                mw_ctx.close()

                # 4. prefers-reduced-motion check
                rm_ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, reduced_motion='reduce')
                rm_ctx.add_cookies(saved_cookies)
                rmp = rm_ctx.new_page()
                rmp.goto(url, wait_until='networkidle')
                rmp.get_by_role('heading', name='Home').wait_for()
                anim_dur = rmp.evaluate('() => getComputedStyle(document.querySelector(".summary-row")).transitionDuration')
                assert anim_dur in ('0s', '1e-05s', '0.00001s'), f'Expected reduced transition duration, got {anim_dur}'
                rm_ctx.close()

                browser.close()

            # Allow intentional browser console entries during negative tests (401 on boot/expired/unauth, 423 on lockout, net::ERR_FAILED on aborted route & offline)
            unexpected = [
                e for e in console_errors
                if not any(ok in e for ok in ('401', '422', '423', '429', '400', 'ERR_FAILED', 'ERR_INTERNET_DISCONNECTED'))
            ]
            assert not server_500s, f'Unexpected 5xx: {server_500s}'
            assert not unexpected, f'Unexpected browser errors: {unexpected}'

            print('CONTRAST_SUMMARY_JSON=' + json.dumps(contrast_findings))
            print('TOUCH_TARGET_SUMMARY_JSON=' + json.dumps(touch_failures))
            assert not touch_failures, f'Interactive mobile controls under 44px: {touch_failures}'
            print('ALL E2E CHECKS COMPLETED CLEANLY!')
            return 0
        except Exception as exc:
            print('=== E2E FAILURE ===', repr(exc), file=sys.stderr)
            print('Console errors:', console_errors, file=sys.stderr)
            server.terminate()
            try:
                out_log, _ = server.communicate(timeout=5)
                print('Server log tail:', out_log[-3000:], file=sys.stderr)
            except Exception:
                pass
            raise
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()


if __name__ == '__main__':
    raise SystemExit(main())
