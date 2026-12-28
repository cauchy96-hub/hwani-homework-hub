# 화니 수학 · 숙제 제출함 (hwani-homework-hub)

유료 `DriveUploader`(월 10,000원)를 대신하는 **0원 숙제 제출함**입니다.
학생은 자기 링크 하나만 열면 되고(비밀번호 없음), 문제 받기 · 동영상 강의 보기 · 숙제(PDF·사진, 수백 MB) 제출을 한 화면에서 합니다.

- 학생 화면: https://cauchy96-hub.github.io/hwani-homework-hub/?t=학생토큰
- 선생님 화면: https://cauchy96-hub.github.io/hwani-homework-hub/teacher.html (PIN 잠금)
- 학생별 링크 15개: [`students_links.json`](students_links.json)
- 파일 저장소: Cloudflare R2 버킷 **`hwani-homework`** (무료 10GB)
- API 서버: Cloudflare Worker **`hwani-homework-hub`** (R2 바인딩 `BUCKET`)

> ⚠️ R2 접속 키(Access Key ID / Secret Access Key)는 이 저장소에도, 브라우저 코드에도 **없습니다**.
> Worker가 Cloudflare의 네이티브 R2 바인딩(`env.BUCKET`)으로만 버킷에 접근합니다.

---

## Worker 배포 — 대시보드에서 2분 (CLI 필요 없음)

1. Cloudflare 대시보드 → **Workers & Pages → Create → Create Worker**
2. 이름 `hwani-homework-hub` → **Deploy**
3. **Edit code** → `worker/worker.js` 내용을 전부 붙여넣기 → **Deploy**
4. **Settings → Bindings → Add → R2 bucket**
   - Variable name: `BUCKET`
   - R2 bucket: `hwani-homework`
   - → **Add binding → Deploy**
5. **Settings → Variables and Secrets → Add**
   - 이름 `ADMIN_PIN`, 값: 선생님 PIN (문자열) → **Save and deploy**
6. Worker 주소(`https://hwani-homework-hub.<계정>.workers.dev`)를 복사해
   `config.js` 의 `WORKER_URL` 에 넣고 커밋·푸시하면 GitHub Pages가 1분 안에 반영합니다.

`wrangler.toml` 로 CLI 배포를 할 수도 있습니다: `cd worker && wrangler deploy` (이때도 `ADMIN_PIN` 은 대시보드 Variables에 넣습니다).

---

## 폴더 구조 (R2)

| 경로 | 내용 | 학생에게 보임? |
|---|---|---|
| `problems/{학생}/{파일명}` | 문제 PDF·사진 | ✅ 그 학생만 |
| `answers/{학생}/{파일명}` | 답지 PDF·PNG | ❌ **절대 안 보임** |
| `submissions/{학생}/{날짜}__{id}/{원본파일명}` | 학생이 제출한 숙제 | 본인 제출 확인만 |
| `_meta/students.json` | 학생 차단 상태(`enabled`) | ❌ |

- 학생이 올린 파일은 **원본 파일 이름 그대로** 마지막 경로에 저장됩니다.
- 같은 이름의 문제/답지를 다시 올리면 덮어씁니다.
- 업로드는 5MB 조각 멀티파트라 500MB PDF도 휴대폰에서 안정적으로 올라가고, 진행률 `%`가 실시간으로 표시됩니다.

---

## API 요약 (모두 `WORKER_URL` 기준, CORS 전체 허용)

### 학생용 (`?t={토큰}`)
| 메서드 · 경로 | 설명 |
|---|---|
| `GET /api/student?t=` | 링크 확인. 차단된 링크는 **403** `접근이 종료된 링크입니다` |
| `GET /api/student/files?t=` | 내 문제 목록 (`problems/{나}/`만) |
| `GET /api/student/download?t=&name={파일명}` | 내 문제 다운로드 (원본 파일명 유지) |
| `GET /api/student/submissions?t=` | 내 제출물 목록 |
| `POST /api/student/upload/init?t=` | `{filename, size, contentType}` → `{key, uploadId, partSize}` |
| `POST /api/student/upload/part?t=&key=&uploadId=&partNumber=` | 5MB 조각 본문(raw) → `{partNumber, etag}` |
| `POST /api/student/upload/complete?t=` | `{key, uploadId, parts:[{partNumber, etag}]}` |
| `POST /api/student/upload/abort?t=` | `{key, uploadId}` |

차단된 학생은 위 **모든 엔드포인트**(`/api/student`, `/api/download`, 업로드 전체)가 403 `접근이 종료된 링크입니다` 를 돌려줍니다.

### 선생님/자동 채점용 (헤더 `X-Admin-Pin: {PIN}` 또는 `?pin={PIN}`)
| 메서드 · 경로 | 설명 |
|---|---|
| `GET /api/admin/ping` | PIN 확인 |
| `GET /api/admin/students` | 15명 이름 · 토큰 · `enabled` |
| `POST /api/admin/student-toggle` | `{name, enabled}` → 즉시 차단/다시 켜기 (`_meta/students.json` 저장) |
| `GET /api/admin/submissions?student=&since=` | 학생 제출물 목록 (최신순, `since`는 ISO 시각) |
| `GET /api/admin/files?type=problems\|answers\|all&student=` | 문제·답지 목록 |
| `GET /api/admin/download?key=` | 문제·답지·제출물 원본 다운로드 |
| `POST /api/admin/upload/init` · `/part` · `/complete` · `/abort` | 문제·답지 멀티파트 업로드 (`type`, `student`, `filename`). 이름에 학생 이름이 없으면 앞에 자동으로 붙음 |
| `DELETE /api/admin/file` | `{key}` 또는 `{keys:[...]}` — 채점 끝난 파일 삭제(용량 확보) |
| `GET /api/admin/stats` | 총 용량·개수·종류별 사용량 (무료 10GB 기준) |

### 자동 채점(Pai) 흐름 예시
1. `GET /api/admin/submissions?since=...` 로 새 제출 확인 → `GET /api/admin/download?key=...` 로 받기
2. `GET /api/admin/files?type=answers&student={이름}` 에서 같은 이름의 답지 받기
3. 채점 후 결과를 드라이브 `콩이방/채점`(`1wGQqtdI5yweTyPLbdmwFYyM8gE5CNGtE`)에 업로드
4. 처리 끝난 제출물·옛 답지는 `DELETE /api/admin/file` 로 삭제

---

## 무료 한도 메모

- R2 저장소: **10GB 무료** / 월 1백만 회 Class A, 1천만 회 Class B 무료
- Workers: 하루 **10만 요청** 무료 — 5MB 조각 업로드라 500MB 파일 한 번이 약 100요청입니다
- 선생님 화면의 `사용 용량` 막대와 `GET /api/admin/stats` 로 10GB에 가까워지는지 늘 확인하고, 채점 끝난 파일은 바로 지워요.
