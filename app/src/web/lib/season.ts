import type { Season } from "../../shared/domain";

// 月（0 始まり）→ 季節。3〜5 月が春、6〜8 月が夏、9〜11 月が秋、12〜2 月が冬
const MONTH_TO_SEASON: Season[] = ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"];

export const currentSeason = (): Season => MONTH_TO_SEASON[new Date().getMonth()] ?? "spring";
