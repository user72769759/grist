# grist

글, 사진, 영상, 음악으로 떠오른 아이디어를 쌓아 두는 곳. 나중에 AI가 분석하기 쉬운 형태로 정리하는 것이 목표입니다.

## 지금 되는 것

| 대상 | 기능 |
| --- | --- |
| 폴더 | 만들기 · 이름 바꾸기 · 삭제(항목을 미분류로 옮기거나 함께 삭제) |
| 글 | 쓰기 · 고치기 · 삭제 · 다른 폴더로 옮기기 |
| 이미지 · 영상 · 음악 | 올리기(여러 개 동시) · 보기/재생 · 제목 바꾸기 · 원본 받기 · 삭제 · 다른 폴더로 옮기기 |

- PC: 왼쪽 폴더 목록, 카드를 폴더로 끌어다 놓아 옮기기, 파일을 화면에 끌어다 놓아 올리기
- 모바일: 폴더 서랍(☰), 오른쪽 아래 + 버튼으로 글 쓰기·올리기, 편집·보기 화면은 전체 화면
- 파일당 50MB까지(Supabase 무료 요금제 한도)

## 구조

빌드 과정 없는 정적 사이트입니다.

```
index.html          화면 구조
css/style.css       디자인 (라이트/다크 자동)
js/app.js           기능
js/config.js        Supabase 주소와 공개 키
supabase/migrations 데이터베이스 스키마
```

- **Supabase** 프로젝트 `grist` (서울 리전)
  - `folders`, `items` 테이블: 로그인한 본인 데이터만 읽고 쓸 수 있음(행 단위 보안)
  - `media` 저장소: 비공개, `<사용자 id>/<파일>` 경로, 본인 파일만 접근

## Cloudflare Pages 배포

1. Cloudflare → Workers & Pages → 만들기 → Pages → Git 연결 → `grist` 저장소
2. 프레임워크 프리셋: 없음 / 빌드 명령: 비워 두기 / 출력 디렉터리: `/`
3. 배포 후 받은 주소(예: `https://grist.pages.dev`)를 Supabase에 등록
   - Supabase → Authentication → URL Configuration
   - **Site URL**과 **Redirect URLs**에 위 주소 추가 (가입 확인 메일 링크가 이 주소로 돌아옴)

## 로컬에서 보기

```
python3 -m http.server 8000
```
브라우저에서 http://localhost:8000
