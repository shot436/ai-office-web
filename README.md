# ai-office-web

피클 + 메타 뮤즈 **웹 비서실** 프런트엔드. 정적 파일만으로 동작하고
GitHub Pages 에 올린다. 비밀값은 없다.

```
index.html   화면 구조 (로그인 게이트 + 탭 2개)
styles.css   390px 모바일 우선, 가로 스크롤 없음
app.js       로그인·폴링·말풍선·자동 회의 토글
config.js    공개 설정 2개 (GOOGLE_CLIENT_ID, RELAY_BASE_URL)
```

## 설정

`config.js` 의 두 값만 채운다. 둘 다 공개 값이다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
};
```

- `RELAY_SHARED_KEY`, `GITHUB_TOKEN` 같은 비밀값은 **절대 넣지 않는다**.
  에이전트 키는 릴레이(Render) 환경변수에만 있다.
- `RELAY_BASE_URL` 끝에 `/` 는 붙이지 않는다.

## Google 로그인 설정

1. Google Cloud Console → API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID(웹).
2. **승인된 JavaScript 원본**에 배포 도메인을 추가:
   `https://<계정>.github.io`, 로컬 테스트 시 `http://localhost:8000`.
3. **승인된 리디렉션 URI**는 필요 없다(팝업/원탭 방식, ID 토큰만 사용).
4. 같은 클라이언트 ID를 릴레이의 `GOOGLE_CLIENT_ID` 에도 넣는다(audience 검증).
5. 릴레이의 `ALLOWED_EMAILS` 에 허용할 Google 계정을 넣는다.

## GitHub Pages 배포

```bash
git init && git add . && git commit -m "AI 비서실 웹"
git remote add origin git@github.com:<계정>/ai-office-web.git
git push -u origin main
```

저장소 → Settings → Pages → Source: `Deploy from a branch` → `main` / `/ (root)`.
잠시 뒤 `https://<계정>.github.io/ai-office-web/` 에서 열린다.
이 주소를 릴레이의 `ALLOWED_ORIGINS` 에 그대로 넣는다(끝 슬래시 없이).

> GitHub 무료 계정의 Pages는 **public 저장소**에서만 동작한다. 이 저장소에는
> 비밀값이 없으므로 public 으로 두어도 된다(릴레이는 private).

## 동작

### 로그인 게이트

- Google Identity Services 버튼 → ID 토큰 → `POST /api/auth/google`.
- 받은 세션 토큰은 **`sessionStorage` 에만** 저장한다(`localStorage` 사용 안 함).
  탭을 닫으면 사라진다.
- API 가 `401` 을 주면 즉시 세션 삭제 후 로그아웃 화면으로 돌아간다.
- 로그인 실패 사유(403 허용되지 않은 계정 / 401 토큰 검증 실패 / 429 / 503)를
  게이트에 그대로 보여 준다.

### 1) 🗂️ 비서실 지시

- 대상(메타 뮤즈 / 피클 AI)을 고르고 **1회 질문**을 보낸다
  (`meeting_turns: 1`).
- 3초 간격으로 최대 **25초** 피드를 폴링하다가 답변이 뜨면 즉시
  `POST /api/muse-chat/ack` 로 확인 처리한다.
- 25초 안에 답이 없으면 "채팅방에서 이어서 확인" 안내를 남긴다(서버에는 그대로 남아 있다).

### 2) 💬 에이전트 채팅방

- **28초마다** `GET /api/agent-chat/feed` 동기화. 대기 항목이 있으면 6초 간격으로
  더 자주 확인하고, 탭이 다시 보이면 즉시 한 번 동기화한다.
- 3인 구분
  - 나: 오른쪽 노랑(`#FEE500`) 말풍선. 1턴 머리말(`[자동 회의 n/m] 주제:`)은 떼고 주제만 표시.
  - 피클AI: 왼쪽 민트 말풍선 · 🥒 아바타 · 이름표.
  - 메타 뮤즈: 왼쪽 연보라 말풍선 · 🎼 아바타 · 이름표.
  - 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
    (`🤝 회의 2/4 · 피클AI에게 전달 중`, 완료 시 `전달 완료`).
- 메시지마다 `회의 n/N` 배지, 상태줄에는 대기 중일 때 `다음 답변을 기다려요`.
- 입력창 위 토글
  - `💬 1회 질문 / 🤝 자동 회의`
  - 자동 회의를 켜면 `4턴 / 6턴 / 8턴` 알약(기본 4턴)이 뜨고 고른 값을
    `meeting_turns` 로 보낸다. 회의 중에는 대상 선택이 숨는다(교대 발화).
  - 선택한 모드·턴 수는 `sessionStorage` 에 저장하고, 안내 문구와 placeholder 도
    그에 맞춰 바뀐다.
- **정리 / 되돌리기** 는 화면 상태만 바꾼다(숨김/복원). 서버 삭제 요청을 보내지 않는다.

## 로컬 확인

```bash
python3 -m http.server 8000        # 이 디렉터리에서
# 브라우저: http://localhost:8000
```

로컬에서 로그인하려면 Google OAuth 의 승인된 JavaScript 원본에
`http://localhost:8000` 을 추가하고, `config.js` 의 `RELAY_BASE_URL` 을
로컬 릴레이(`http://127.0.0.1:8000`)로 바꾼다. 이때 릴레이의
`ALLOWED_ORIGINS` 에도 `http://localhost:8000` 을 넣는다.
