import { getLocale, useT, type Locale } from '../i18n/locale';

// Feature-local fallbacks keep the spend/consent copy readable before the
// central dictionaries load; normal locale entries take precedence.
const copy = {
  'Flow 余额': ['Flow balance', 'Flow 잔액'],
  '余额未知': ['Balance unavailable', '잔액을 확인할 수 없음'],
  '更新时间未知': ['Update time unavailable', '확인 시각 미제공'],
  '刷新余额': ['Refresh balance', '잔액 새로고침'],
  '重新获取余额': ['Retry balance check', '잔액 확인 다시 시도'],
  '正在获取余额…': ['Checking balance…', '잔액 확인 중…'],
  '未能刷新余额。请重试。': ['Balance check failed. Please retry.', '잔액을 확인하지 못했습니다. 다시 시도하세요.'],
  '上次确认的余额': ['Last known balance', '마지막으로 확인한 잔액'],
  '预计用量': ['Estimated usage', '예상 사용량'],
  '0 个 Flow 视频积分 · 每日图片配额另计': ['0 Flow video credits · separate daily image quota', '0 Flow 영상 크레딧 · 일일 이미지 할당량 별도'],
  '约 {lo}–{hi} 个积分（取决于方案）': ['About {lo}–{hi} credits, depending on plan', '요금제에 따라 약 {lo}~{hi}크레딧'],
  '符合条件的方案：低优先级预计 0 个积分': ['Estimated 0 credits at lower priority on eligible plans', '지원 요금제에서 낮은 우선순위로 생성 시 예상 0크레딧'],
  '每次使用上限（--max-credits）': ['Per-video cap (--max-credits)', '영상 1회 한도 (--max-credits)'],
  '上限可能低于预计用量。Flow 可能会拒绝本次生成。': ['The cap is below the upper estimate. Flow may decline this generation.', '한도가 예상 사용량보다 낮을 수 있습니다. Flow에서 생성을 거부할 수 있습니다.'],
  '允许本次最多使用 {n} 个 Flow 视频积分': ['Allow up to {n} Flow video credits for this video', '이 영상에 Flow 크레딧을 최대 {n}개 사용하는 데 동의합니다'],
  '余额为零，无法确认视频生成。': ['There are no Flow credits available for video.', '잔액이 0이어서 영상 생성을 승인할 수 없습니다.'],
  '请输入大于零的整数。': ['Enter a positive whole number.', '1 이상의 정수를 입력하세요.'],
  '润色提示词': ['Enhance prompt', '프롬프트 다듬기'],
  '正在润色提示词…': ['Enhancing prompt…', '프롬프트를 다듬는 중…'],
  '润色预览': ['Prompt preview', '다듬은 프롬프트 미리보기'],
  '画面内容': ['Visual', '시각'],
  '画面构图': ['Framing', '구도'],
  '镜头设计': ['Camera', '카메라'],
  '画面光照': ['Lighting', '조명'],
  '画面运动': ['Motion', '움직임'],
  '画面风格': ['Style', '스타일'],
  '应用': ['Apply', '적용'],
  '保留原文': ['Keep original', '원본 유지'],
  '将应用的提示词': ['Prompt to apply', '적용할 프롬프트'],
  '未配置润色模型。可以继续使用原提示词。': ['No enhancement model configured. You can use your original prompt.', '다듬기 모델이 설정되지 않았습니다. 원본으로 계속할 수 있습니다.'],
  '润色暂不可用。可以继续使用原提示词。': ['Enhancement unavailable. You can use your original prompt.', '지금은 다듬을 수 없습니다. 원본으로 계속할 수 있습니다.'],
  '未收到有效的预览。可以继续使用原提示词。': ['No valid preview returned. You can use your original prompt.', '올바른 미리보기를 받지 못했습니다. 원본으로 계속할 수 있습니다.'],
} as const;

export type GenerationCreditCopyKey = keyof typeof copy;
type CreditCopyParams = Record<string, string | number>;

/** Resolve feature copy before/after the central dictionary loads; Chinese stays the source. */
export function resolveGenerationCreditCopy(
  key: GenerationCreditCopyKey, translated: string, locale: Locale, params?: CreditCopyParams,
): string {
  const value = translated !== key || locale === 'zh' ? translated : copy[key][locale === 'ko' ? 1 : 0];
  return params ? value.replace(/\{(\w+)\}/g, (m, k: string) => String(params[k] ?? m)) : value;
}

export function useGenerationCreditCopy() {
  const t = useT();
  return (key: GenerationCreditCopyKey, params?: CreditCopyParams) =>
    resolveGenerationCreditCopy(key, t(key), getLocale(), params);
}
