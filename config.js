/**
 * 화니 수학 · 숙제 제출함 공개 설정 파일
 *
 * - 여기에는 비밀 키가 없습니다. R2 접속 키/시크릿은 어디에도 저장하지 않고,
 *   Cloudflare Worker가 R2 바인딩(BUCKET)으로만 접근합니다.
 * - WORKER_URL 이 "YOUR-WORKER-URL" 이면 미리보기(데모) 모드로 보입니다.
 */
window.HWANI_CONFIG = {
  WORKER_URL: "https://hwani-homework-hub.caychy96.workers.dev",

  // 학생 15명 · 링크 토큰(학생별 고유 12자리)
  STUDENTS: [
    { name: "예성", token: "esvCapsQG94a" },
    { name: "현태", token: "SLpTUHFm2kdY" },
    { name: "도한", token: "4mYECYY8csf5" },
    { name: "리우", token: "xpNUURtjYEhx" },
    { name: "호담", token: "hC3LGtZBDFEe" },
    { name: "예준", token: "YRdYL7ANFVRb" },
    { name: "희원", token: "yPc2kUdrsCfM" },
    { name: "하윤고2", token: "a2EnYZtvDnqk" },
    { name: "유나", token: "LAeJCwCCuWpQ" },
    { name: "도윤", token: "vwNs3uzNkTex" },
    { name: "유림", token: "5H66mAhTCtrm" },
    { name: "서현", token: "FmLw43bLKPhV" },
    { name: "하윤", token: "GXL6apueg2DA" },
    { name: "서윤", token: "65sWXADp6j3P" },
    { name: "정찬", token: "ttXXu9UBD55F" }
  ],

  // 📺 동영상 강의실 링크
  LECTURE_LINKS: [
    {
      emoji: "📘",
      label: "개념노트 (중등)",
      desc: "중등 개념 정리",
      url: "https://drive.google.com/drive/folders/1PCGj2pimXtZddBDrj0jmh48Yi5H_9k6Q"
    },
    {
      emoji: "📗",
      label: "개념노트 (고등)",
      desc: "고등 개념 정리",
      url: "https://drive.google.com/drive/folders/1YQlFYxOhELDnKc-eKPHVCnPjE-yvWWP9"
    },
    {
      emoji: "🧠",
      label: "상식",
      desc: "상식 모음",
      url: "https://drive.google.com/drive/folders/1wYHYPIjykE7BBFbAcFi8bJjIi0NgWikK"
    }
  ]
};
