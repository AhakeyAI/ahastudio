import { z } from 'zod';

// Only the host can report an OS denial. Neither capture surface supplies
// user-visible text, device names or raw exceptions.
export const captureFailure = z.enum(['denied', 'missing', 'busy', 'module', 'init', 'capture']);
export const microphoneErrors: Record<z.infer<typeof captureFailure> | 'system', string> = {
  system: '系统未授权麦克风，请在系统设置的「隐私与安全性」中允许麦克风访问，或使用文字。',
  denied: '浏览器拒绝了麦克风访问，请检查麦克风权限或使用文字。',
  missing: '未找到可用的麦克风，请连接输入设备或使用文字。',
  busy: '麦克风被占用或无法读取，请关闭其他录音应用后重试，或使用文字。',
  module: '录音处理模块加载失败，请重新打开讨论室或使用文字。',
  init: '麦克风初始化失败，请检查音频设置或使用文字。',
  capture: '麦克风采集中断，请检查输入设备或使用文字。',
};
