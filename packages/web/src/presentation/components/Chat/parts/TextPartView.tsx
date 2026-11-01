/**
 * 文本片段视图
 *
 * 用户消息按原样展示（保留换行），助手消息走 Markdown 渲染。
 * 只负责「一段文本长什么样」，不关心消息层级与布局。
 */

import { Typography } from 'antd';
import Markdown from '../Markdown';

const { Text } = Typography;

interface TextPartViewProps {
  text: string;
  /** true：纯文本展示（用户输入），false：Markdown（助手输出） */
  plain?: boolean;
}

export default function TextPartView({ text, plain = false }: TextPartViewProps) {
  if (plain) {
    return <Text className="message-text">{text}</Text>;
  }
  return <Markdown>{text}</Markdown>;
}
