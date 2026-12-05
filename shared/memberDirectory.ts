// Names supplied in the colleague roster on 2026-10-31, plus user-confirmed additions.
// These are display names only: login IDs, ownership, and credentials stay unchanged.
export const memberDirectory: Readonly<Record<string, string>> = {
  jyh: "蒋玉骅",
  czx: "陈梓心",
  dxl: "杜小龙",
  grj: "葛瑞佳",
  gyj: "郭毅钧",
  lzc: "林子川",
  lyr: "刘宇茹",
  ljj: "卢俊杰",
  llq: "罗鹭青",
  qcf: "曲超峰",
  szh: "苏振浩",
  wxr: "王旭然",
  wy: "王熠",
  wzk: "王喆恺",
  wm: "吴明",
  ywh: "姚文昊",
  zqw: "张琦闻",
  zqy: "张钦禹",
  zk: "郑锴",
  zhn: "朱华楠",
  zyr: "朱一然",
  wqm: "吴启蒙",
  lgy: "陆冠宇"
};

export function memberRealName(userId: string): string | null {
  return Object.hasOwn(memberDirectory, userId) ? memberDirectory[userId] : null;
}
