# grist

떠오른 단어를 쌓고, 신경망처럼 잇는 곳. 모아 둔 단어로 AI가 에세이·세계관을 쓰거나 결이 맞는 새 단어를 찾아 줍니다.

## 쓰는 법

- **단어 추가**: 아래 칸에 적고 Enter. 쉼표로 여러 개를 한 번에 넣을 수 있어요.
- **이어 붙이기**: 단어를 누른 채로 새 단어를 적으면 그 단어에 바로 이어져요. 이미 있는 단어를 적으면 새로 만들지 않고 연결만 해요.
- **잇기 · 끊기**: 단어를 누르고 '잇기' → 다른 단어를 누르면 연결, 이어진 단어 칩의 ✕로 끊기.
- **고치기**: 단어 이름, 메모, 폴더를 바꾸거나 삭제. 두 번 눌러도 열려요.
- **단어 복사**: 위의 '단어 복사' → 지금 보이는 망의 모든 단어를 `쉼표로` / `줄마다` / `연결까지` 형식으로 클립보드에 복사.
- **폴더**: 폴더는 망 안에서 주황색 중심점이 되어 그 폴더의 단어들을 묶어요. 폴더를 고르면 그 폴더의 망만 보여요.
- **맷돌 (AI)**: 단어를 눌러 '맷돌'로 담거나(안 담으면 지금 망 전체), 방향을 적고
  - 에세이 · 세계관 쓰기: 결과의 제목이 새 단어, 본문이 메모가 되어 망에 이어져요.
  - 비슷한 단어 찾기: 새 단어 8개를 제안하고, 고르면 관련 단어에 이어져요.

점 크기는 연결 수에 따라 커지고, 속이 빈 점은 아직 아무 데도 이어지지 않은 단어예요.
선: 실선 = 직접 이음, 주황 점선 = AI가 만든 연결, 흐린 점선 = 폴더.

PC 단축키: `/` 단어 칸으로, `Esc` 고르기 해제.

## 구조

빌드 과정 없는 정적 사이트입니다.

```
index.html          화면 구조
css/style.css       디자인 (라이트/다크 자동)
js/app.js           기능
js/graph.js         신경망 화면 (배치 계산, 끌기·확대)
js/config.js        Supabase 주소와 공개 키
supabase/migrations 데이터베이스 스키마
supabase/functions  AI 함수 (ai)
```

- **Supabase** 프로젝트 `grist` (서울 리전)
  - `folders`, `items`(단어: `kind = 'text'`, `title` = 단어, `body` = 메모), `links`(단어 사이 연결)
  - 로그인한 본인 데이터만 읽고 쓸 수 있음(행 단위 보안)
  - AI: Edge Function `ai`가 Claude API를 부릅니다. Supabase → Edge Functions → Secrets에 `ANTHROPIC_API_KEY`가 있어야 합니다. (모델을 바꾸려면 `ANTHROPIC_MODEL`)

## Cloudflare Pages 배포

1. Cloudflare → Workers & Pages → 만들기 → Pages → Git 연결 → `grist` 저장소
2. 프레임워크 프리셋: 없음 / 빌드 명령: 비워 두기 / 출력 디렉터리: `/`
3. 배포 주소(예: `https://grist.pages.dev`)를 Supabase → Authentication → URL Configuration의 **Site URL**과 **Redirect URLs**에 추가

## 로컬에서 보기

```
python3 -m http.server 8000
```
