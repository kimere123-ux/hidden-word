# HIDDEN WORD — 시놀로지 NAS (Container Manager / Docker) 배포 가이드

`node:22-alpine` 공식 이미지에 `server.js`와 `index.html`을 읽기 전용(`:ro`)으로 마운트해 실행합니다.
- **외부 패키지 설치(`npm install`) 없음** · **이미지 빌드 없음** · **시놀로지 HDD 쓰기 0% (100% RAM 중계)**
- **429 일일 한도 없음** · **실시간 SSE 푸시 (10~20ms 초저지연)**
- 앞으로 `index.html`만 교체(또는 `git pull`)하면 **컨테이너 재시작 없이 새로고침만으로 즉시 업데이트**됩니다.

---

## 1단계: 시놀로지에 폴더 준비
시놀로지 File Station에서 `/docker/hidden-word` 폴더를 만들고 아래 4개 파일을 넣습니다 (또는 SSH에서 `git clone https://github.com/kimere123-ux/hidden-word.git`):
- `index.html`
- `apple-touch-icon.png`
- `server.js`
- `docker-compose.yml`

---

## 2단계: Container Manager에서 프로젝트 실행
1. DSM **Container Manager** → 좌측 **프로젝트(Project)** → **생성(Create)**
2. 프로젝트 이름: `hidden-word`
3. 경로(Path): `/docker/hidden-word` 선택 → **기존 `docker-compose.yml` 사용**
4. 다음 → 시작!
5. 확인: 브라우저에서 `http://시놀로지내부IP:8787/api/ping` 접속 시 `{"ok":true,"mode":"synology-sse","sse":true,...}`가 뜨면 성공!

*(포트 `8787`이 이미 사용 중이라면 `docker-compose.yml`의 `"8787:8787"` 앞쪽 숫자만 `"8788:8787"` 등으로 바꾸시면 됩니다.)*

---

## 3단계: DSM 역방향 프록시(HTTPS) 연결
1. DSM **제어판** → **로그인 포털** → **고급** → **역방향 프록시** → **생성**
2. **일반** 탭:
   - 설명: `HIDDEN WORD`
   - **소스**: 프로토콜 `HTTPS`, 호스트 이름 `word.내도메인` *(쓰시는 synology.me 또는 개인 도메인)*, 포트 `443`
   - **대상**: 프로토콜 `HTTP`, 호스트 이름 `localhost` *(또는 시놀로지 내부 IP)*, 포트 `8787`
3. **사용자 지정 머리글(Custom Header)** 탭 → **생성** → **WebSocket** 클릭 *(Upgrade / Connection 헤더 자동 추가)*
   - *(참고: `server.js`가 이미 `X-Accel-Buffering: no` 헤더를 내려주므로 Nginx가 SSE 실시간 스트림을 버퍼링 없이 즉시 밀어줍니다!)*
4. 저장 후 `https://word.내도메인` 접속 → 로비 상태창에 **`🟢 전용 서버 직결됨 (초저지연 SSE · 무제한)`** 이 뜨면 완료!
   - *(주의: 제어판 → 보안 → 인증서에서 `word.내도메인`에 SSL 인증서가 연결되어 있어야 iPhone Safari에서도 경고 없이 바로 열립니다.)*

---

## 4단계: 집 Wi-Fi WireGuard 예외 (Split Tunnel) 팁
- WireGuard 클라이언트/공유기 설정에서 **시놀로지 내부 IP 대역(예: `192.168.0.0/24`)** 또는 **시놀로지 도메인/IP**를 VPN 우회(예외) 처리하면 집 Wi-Fi에서도 VPN을 거치지 않고 1~5ms 직결됩니다.
- *(사실 전용 서버는 429 IP 한도가 아예 없기 때문에, WireGuard 예외를 안 걸고 VPN을 그대로 통과해도 429 오류 없이 정상 작동합니다! 다만 예외를 걸면 속도가 더 빠릅니다.)*
