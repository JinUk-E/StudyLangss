// 밖으로 나가는 연결의 IPv4/IPv6 자동 선택 대기 시간 (2026-12-09).
// Node 기본값 250ms는 텔레그램처럼 TCP 연결에 250ms 넘게 걸리는 곳에서, IPv6 출구가 없는 이 맥에서는
// IPv4 시도를 끊고 IPv6로 넘어갔다가 둘 다 실패(ETIMEDOUT)한다. 니지카 답장·소식 알림·원문 읽기가 조용히 실패했다.
import net from 'node:net';

export const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2000;
net.setDefaultAutoSelectFamilyAttemptTimeout(AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS);
