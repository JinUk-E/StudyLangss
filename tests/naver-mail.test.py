import importlib.util
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('naver_mail', 'scripts/news/naver_mail.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class Mail:
    def __init__(self, *args, **kwargs): self.calls = []
    def login(self, *args): self.calls.append(('login',))
    def select(self, mailbox, readonly=False):
        self.calls.append(('select', mailbox, readonly)); return 'OK', []
    def uid(self, action, *args):
        self.calls.append((action, *args))
        if action == 'search': return 'OK', [b'1 2']
        headers = b'Subject: Interview invitation\r\nFrom: jobs@example.com\r\nDate: Thu, 5 Nov 2026 09:00:00 +0900\r\n\r\n' if args[0] == b'2' else b'Subject: Hello\r\nFrom: friend@example.com\r\n\r\n'
        return 'OK', [(b'header', headers)]
    def logout(self): self.calls.append(('logout',))

class Tests(unittest.TestCase):
    def test_readonly_peek_and_filter(self):
        mail = Mail()
        with patch.object(module, 'get_credentials', return_value=('user', 'secret')), patch.object(module.imaplib, 'IMAP4_SSL', return_value=mail):
            result = module.collect()
        self.assertEqual(result['scanned'], 2)
        self.assertEqual([i['subject'] for i in result['items']], ['Interview invitation'])
        self.assertIn(('select', 'INBOX', True), mail.calls)
        self.assertTrue(all('BODY.PEEK[HEADER.FIELDS' in call[2] for call in mail.calls if call[0] == 'fetch'))
        self.assertEqual(mail.calls[-1], ('logout',))


class BodyTests(unittest.TestCase):
    def test_unknown_korean_charset_alias_does_not_fail(self):
        raw = '면접 안내'.encode('euc-kr')
        encoded = '=?cseuckr?B?' + __import__('base64').b64encode(raw).decode() + '?='
        self.assertEqual(module.decode(encoded), '면접 안내')
        self.assertEqual(module.decode_bytes(raw, 'ks_c_5601-1987'), '면접 안내')
        self.assertEqual(module.decode_bytes('안내'.encode('utf-8'), 'x-no-such-charset'), '안내')

    def test_schedule_hints_extracts_dates_without_body(self):
        raw = ('Content-Type: text/plain; charset=utf-8\r\n\r\n'
               '면접 일정: 2026년 11월 13일 오후 7시 30분\n'
               '서류 제출 마감 2026-11-12 18:00\n'
               '개인정보와 비밀 내용은 반환되면 안 됩니다.').encode()
        result = module.schedule_hints(raw)
        self.assertEqual(result, [{'date':'2026-11-13','time':'19:30','kind':'event'}, {'date':'2026-11-12','time':'18:00','kind':'task'}])
        self.assertNotIn('개인정보', str(result))
    def test_schedule_mode_fetches_bodies_only_for_recruitment_headers(self):
        from email.utils import format_datetime
        from datetime import datetime, timezone
        class ScheduleMail(Mail):
            def uid(self, action, *args):
                self.calls.append((action, *args))
                if action == 'search': return 'OK', [b'1 2']
                if 'HEADER.FIELDS' in args[1]:
                    date = format_datetime(datetime.now(timezone.utc)).encode()
                    subject = b'Interview invitation' if args[0] == b'2' else b'Hello friend'
                    return 'OK', [(b'header',b'Subject: '+subject+b'\r\nFrom: sender@example.com\r\nDate: '+date+b'\r\n\r\n')]
                return 'OK', [(b'body',b'Content-Type: text/plain\r\n\r\nInterview 2030-11-13 19:30\nSECRET RAW BODY')]
        mail=ScheduleMail()
        with patch.object(module,'get_credentials',return_value=('user','secret')),patch.object(module.imaplib,'IMAP4_SSL',return_value=mail):
            result=module.collect(include_schedule=True)
        body_fetches=[c for c in mail.calls if c[0]=='fetch' and 'BODY.PEEK[]' in c[2]]
        self.assertEqual(len(body_fetches),1)
        self.assertEqual(body_fetches[0][1],b'2')
        self.assertEqual(result['items'][0]['scheduleHints'][0]['date'],'2030-11-13')
        self.assertNotIn('SECRET RAW BODY',str(result))
    def test_label_and_date_on_adjacent_lines(self):
        raw='Content-Type: text/plain; charset=utf-8\r\n\r\n면접 일정:\n2026년 11월 13일 오후 7시 30분'.encode()
        self.assertEqual(module.schedule_hints(raw), [{'date':'2026-11-13','time':'19:30','kind':'event'}])
    def test_invalid_or_ambiguous_dates_are_not_invented(self):
        raw = b'Content-Type: text/plain\r\n\r\nInterview 2026-02-31 10:00\nInterview 2026-11-12 10:00 / 2026-11-13 12:00\n'
        self.assertEqual(module.schedule_hints(raw), [])

if __name__ == '__main__': unittest.main()
