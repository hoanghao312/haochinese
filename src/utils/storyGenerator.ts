import { Folder, SavedWord } from '../types';
import { compareWordsDefaultOrder } from './wordDataSync';

export type StoryFormat = 'dialogue' | 'passage';
export type StoryFilterType = 'vocab' | 'folder' | 'topic';

export interface StoryGenerationOptions {
  format: StoryFormat;
  count: number;
  length: number;
  filterType: StoryFilterType;
  unknownStart: number;
  unknownEnd: number;
  folderId: string;
  saveFolderId?: string;
  topic?: string;
}

export interface GeneratedLessonItem {
  title: string;
  text: string;
}

export function getFolderPath(
  folders: Folder[] | undefined,
  folderId: string,
  visited = new Set<string>()
): string {
  if (!folders || !folderId || visited.has(folderId)) return '';
  visited.add(folderId);
  const folder = folders.find((f) => f.id === folderId);
  if (!folder) return '';
  if (!folder.parentId) return folder.name;
  const parentPath = getFolderPath(folders, folder.parentId, visited);
  return parentPath ? `${parentPath} / ${folder.name}` : folder.name;
}

export function getDescendantFolderIds(
  folders: Folder[] | undefined,
  parentId: string,
  visited = new Set<string>()
): string[] {
  if (!folders || !parentId || visited.has(parentId)) return [];
  visited.add(parentId);
  const children = folders.filter((cf) => cf.parentId === parentId).map((cf) => cf.id);
  return children.reduce((acc, childId) => {
    if (visited.has(childId)) return acc;
    return [...acc, childId, ...getDescendantFolderIds(folders, childId, visited)];
  }, [] as string[]);
}

export function sortWordsForStoryContext<T extends Partial<SavedWord>>(words: T[]): T[] {
  return [...words].sort(compareWordsDefaultOrder);
}

export function buildNotebookVocabularyContext(savedWords: SavedWord[]): string {
  const sortedWords = sortWordsForStoryContext(savedWords);
  const vocabularyList = sortedWords
    .map((w, index) => {
      let info = `${index + 1}. Từ vựng: ${w.text} | Pinyin: ${w.pinyin} | Nghĩa: ${w.translation}`;
      if (w.hskLevel) info += ` | Cấp độ: ${w.hskLevel}`;
      if (w.partOfSpeech) info += ` | Từ loại: ${w.partOfSpeech}`;
      if (w.example) {
        info += ` | Ví dụ: ${w.example.chinese} (${w.example.pinyin}) - ${w.example.vietnamese}`;
      }
      return info;
    })
    .join('\n');

  return `TÀI LIỆU (DANH SÁCH TỪ VỰNG CỦA TÔI):\n${vocabularyList}`;
}

/**
 * Xây dựng ngữ cảnh gọn nhẹ hơn cho tạo bài học trong thư mục, tránh payload quá lớn
 * khiến model mất thời gian hoặc timeout khi kho từ vựng có hàng nghìn từ.
 */
export function buildStoryGenerationContext(
  savedWords: SavedWord[],
  options: StoryGenerationOptions,
  folders: Folder[]
): string {
  if (!savedWords || savedWords.length === 0) return '';

  const sortedWords = sortWordsForStoryContext(savedWords);
  let targetWords: SavedWord[] = [];

  if (options.filterType === 'folder' && options.folderId) {
    const validIds = [options.folderId, ...getDescendantFolderIds(folders, options.folderId)];
    targetWords = sortedWords.filter((w) => w.folderId && validIds.includes(w.folderId));
  } else if (options.filterType === 'vocab') {
    const unknownWords = sortedWords.filter((w) => !w.isKnown);
    const low = Math.min(options.unknownStart, options.unknownEnd);
    const high = Math.max(options.unknownStart, options.unknownEnd);
    targetWords = unknownWords.slice(Math.max(0, low - 1), Math.min(unknownWords.length, high));
  }

  const targetIds = new Set(targetWords.map((w) => w.id));
  const suspendedHelpers = sortedWords
    .filter((w) => !w.isKnown && Boolean(w.isSuspended) && !targetIds.has(w.id))
    .slice(0, 800);

  const formatCompact = (w: SavedWord, index: number) =>
    `${index + 1}. ${w.text}${w.pinyin ? ` (${w.pinyin})` : ''}${w.translation ? `: ${w.translation}` : ''}`;

  const sections: string[] = [];
  if (targetWords.length > 0) {
    sections.push(
      `TỪ VỰNG BẮT BUỘC:\n${targetWords.map((w, i) => formatCompact(w, i)).join('\n')}`
    );
  }
  if (suspendedHelpers.length > 0) {
    sections.push(
      `TỪ VỰNG TẠM HOÃN HỖ TRỢ NỐI CÂU:\n${suspendedHelpers.map((w) => w.text).join(', ')}`
    );
  }

  return sections.join('\n\n') || `TỪ VỰNG THƯ VIỆN:\n${sortedWords.slice(0, 100).map((w, i) => formatCompact(w, i)).join('\n')}`;
}

export function buildStoryPrompt(params: {
  savedWords: SavedWord[];
  folders: Folder[];
  options: StoryGenerationOptions;
  structuredLessonOutput?: boolean;
  targetFolderName?: string | null;
}): { prompt?: string; error?: string; useFreeChat?: boolean } {
  const { savedWords, folders, options, structuredLessonOutput = false, targetFolderName } = params;
  const { format, count, length, filterType, unknownStart, unknownEnd, folderId, topic } = options;

  const sortedSavedWords = sortWordsForStoryContext(savedWords || []);
  const suspendedWords = Array.from(
    new Set(sortedSavedWords.filter((w) => !w.isKnown && Boolean(w.isSuspended)).map((w) => w.text))
  );
  const compactKnownWords = suspendedWords.slice(0, 800);
  const buildStrictSuspendedStr = (requiredWords: string[]) => {
    const requiredSet = new Set(requiredWords);
    const allowedConnectors = compactKnownWords.filter((word) => !requiredSet.has(word));
    return allowedConnectors.length > 0
      ? `\n\nĐIỀU KIỆN NGHIÊM NGẶT CHO CÁC TỪ CÒN LẠI:\nCác từ vựng còn lại (ngoài danh sách bắt buộc trên) dùng để nối câu TUYỆT ĐỐI CHỈ ĐƯỢC LẤY trong danh sách "Tạm hoãn" sau đây của tôi:\n${allowedConnectors.join(', ')}\n(Không được tự ý dùng từ mới, ngoại trừ các trợ từ ngữ pháp cơ bản như de, le, ma...)`
      : `\n\nĐIỀU KIỆN NGHIÊM NGẶT CHO CÁC TỪ CÒN LẠI:\nHãy dùng càng ít từ vựng bên ngoài càng tốt vì danh sách "Tạm hoãn" của tôi đang trống. Chỉ dùng các đại từ và trợ từ ngữ pháp thật sự cơ bản.`;
  };
  const knownStr =
    compactKnownWords.length > 0
      ? `\n\nĐIỀU KIỆN NGHIÊM NGẶT CHO CÁC TỪ CÒN LẠI:\nCác từ vựng còn lại trong câu chuyện dùng để nối câu TUYỆT ĐỐI CHỈ ĐƯỢC LẤY trong danh sách "Tạm hoãn" sau đây của tôi:\n${compactKnownWords.join(', ')}\n(Không được tự ý dùng từ mới, ngoại trừ các trợ từ ngữ pháp cơ bản như de, le, ma...)`
      : '';

  const formatRequirements =
    format === 'dialogue'
      ? `\nHÌNH THỨC BẮT BUỘC: ĐOẠN HỘI THOẠI ĐỐI ĐÁP GIỮA 2 NGƯỜI (1 NAM VÀ 1 NỮ).
- Bắt buộc phải viết dưới dạng đoạn hội thoại giao tiếp tự nhiên qua lại giữa một nhân vật nam và một nhân vật nữ.
- Bối cảnh bắt buộc: cuộc trò chuyện giữa 2 người bạn thân là sinh viên đại học, khoảng 20 tuổi (đời sống ký túc xá, lớp học, thi cử, câu lạc bộ, ăn uống, hẹn hò cuối tuần, làm thêm...). Giọng văn trẻ trung, thân mật, tự nhiên như bạn bè đồng trang lứa, xưng hô ngang hàng (như 你, 我, tên gọi thân mật), không dùng giọng trang trọng hay kiểu thầy–trò, cha–con.
- Mỗi câu thoại phải ghi rõ người nói ở đầu mỗi câu, tách câu xuống dòng rõ ràng (dùng "男：" cho từng câu của nhân vật nam và "女：" cho từng câu của nhân vật nữ).${
          structuredLessonOutput
            ? ''
            : '\n- Các từ vựng bắt buộc phải được lồng ghép tự nhiên vào lời thoại của cả 2 nhân vật và được in đậm bằng dấu ** (ví dụ: **从前**).'
        }`
      : `\nHÌNH THỨC BẮT BUỘC: ĐOẠN VĂN KỂ CHUYỆN / ĐỘC THOẠI (CHỈ 1 NGƯỜI).
- Viết dưới dạng một đoạn văn liền mạch, độc thoại hoặc tự sự miêu tả của một người như thường lệ.${
          structuredLessonOutput
            ? ''
            : '\n- Các từ vựng bắt buộc phải được in đậm bằng dấu ** (ví dụ: **从前**).'
        }`;

  const constraintsStr = structuredLessonOutput
    ? `\n\nYÊU CẦU QUAN TRỌNG & ĐỊNH DẠNG ĐẦU RA:
1. Tạo chính xác ${count} ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} khác nhau.
2. Tuyệt đối KHÔNG trả về pinyin, KHÔNG dịch nghĩa tiếng Việt, KHÔNG viết lời chào/giải thích/ghi chú tiếng Việt, KHÔNG dùng dấu ** in đậm. Toàn bộ phần CONTENT phải là 100% tiếng Trung thuần túy để đưa thẳng vào trình đọc & phát âm.
3. Mỗi bài PHẢI được bọc đúng chuẩn theo mẫu sau để hệ thống tách bài và lưu tự động vào thư mục:
===LESSON_START===
TITLE: <Tiêu đề ngắn gọn bằng tiếng Trung (2-10 chữ, tự nhiên, đúng chủ đề)>
CONTENT:
<Nội dung 100% tiếng Trung>
===LESSON_END===${formatRequirements}`
    : `\n\nYÊU CẦU QUAN TRỌNG:
1. Tạo chính xác ${count} ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} khác nhau.
2. Tuyệt đối KHÔNG trả về pinyin, KHÔNG dịch nghĩa tiếng Việt trong phần nội dung ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'}. Toàn bộ phần nội dung phải là 100% tiếng Trung (chỉ giữ lại ký hiệu in đậm **).
3. Nếu như có xuất hiện từ tiếng Anh hoặc từ phát sinh ngoài danh sách để kết nối câu, hãy dịch từ đó ra tiếng Trung và note lại từ vựng tiếng Trung đó (kèm nghĩa tiếng Việt) ở danh sách ghi chú bên dưới cùng.${formatRequirements}`;

  if (filterType === 'topic') {
    const cleanTopic = (topic || '').trim() || targetFolderName || 'Cuộc sống hàng ngày';
    const prompt = `Tạo ${count} ${format === 'dialogue' ? 'đoạn hội thoại đối đáp giữa 2 người (1 nam và 1 nữ)' : 'câu chuyện/đoạn văn'} bằng tiếng Trung giao tiếp tự nhiên, gần gũi, mỗi ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} khoảng ${length} chữ về chủ đề / từ khóa: "${cleanTopic}".${knownStr}${constraintsStr}`;
    return { prompt, useFreeChat: true };
  }

  if (!savedWords || savedWords.length === 0) {
    return { error: 'Bạn chưa có từ vựng nào trong thư viện để tạo theo từ vựng. Hãy chọn tab "Chủ đề" để tạo câu chuyện trực tiếp.' };
  }

  if (filterType === 'vocab') {
    const unknownWords = sortedSavedWords.filter((w) => !w.isKnown);
    if (unknownWords.length === 0) {
      return { error: 'Bạn chưa có từ "Chưa biết" nào trong thư viện. Hãy chọn tab "Theo thư mục" hoặc "Chủ đề".' };
    }

    const low = Math.min(unknownStart, unknownEnd);
    const high = Math.max(unknownStart, unknownEnd);
    const uStart = Math.max(0, low - 1);
    const uEnd = Math.min(unknownWords.length, high);
    const selectedUnknown = unknownWords.slice(uStart, uEnd).map((w) => w.text);
    if (selectedUnknown.length === 0) {
      return { error: 'Phạm vi từ đã chọn không chứa từ vựng nào.' };
    }

    const reqStr = `\n- Từ vựng bắt buộc (${selectedUnknown.length} từ): ${selectedUnknown.join(', ')}`;
    const strictSuspendedStr = buildStrictSuspendedStr(selectedUnknown);
    const boldInstruction = structuredLessonOutput
      ? ''
      : '\n\nHãy làm nổi bật (in đậm) các từ vựng bắt buộc trên trong nội dung.';
    const prompt = `Tạo ${count} ${format === 'dialogue' ? 'đoạn hội thoại đối đáp giữa 2 người (1 nam và 1 nữ)' : 'câu chuyện/đoạn văn'} bằng tiếng Trung, mỗi ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} khoảng ${length} chữ, chứa các từ vựng bắt buộc sau đây:${reqStr}${boldInstruction}${strictSuspendedStr}${constraintsStr}`;

    return { prompt };
  }

  if (!folderId) {
    return { error: 'Vui lòng chọn một thư mục.' };
  }

  const folderName = getFolderPath(folders, folderId) || 'Thư mục';
  const validFolderIds = [folderId, ...getDescendantFolderIds(folders, folderId)];
  const folderWords = sortedSavedWords
    .filter((w) => w.folderId && validFolderIds.includes(w.folderId))
    .map((w) => w.text);

  if (folderWords.length === 0) {
    return { error: `Thư mục "${folderName}" chưa có từ vựng nào trong Kho từ vựng. Hãy chọn thư mục khác, tab "Từ vựng", hoặc tab "Chủ đề".` };
  }

  const strictKnownStr = buildStrictSuspendedStr(folderWords);

  const boldInstruction = structuredLessonOutput
    ? ''
    : '\n\nHãy làm nổi bật (in đậm) các từ vựng bắt buộc trên trong nội dung.';
  const prompt = `Tạo ${count} ${format === 'dialogue' ? 'đoạn hội thoại đối đáp giữa 2 người (1 nam và 1 nữ)' : 'câu chuyện/đoạn văn'} bằng tiếng Trung, mỗi ${format === 'dialogue' ? 'đoạn hội thoại' : 'câu chuyện'} khoảng ${length} chữ, CHỨA TOÀN BỘ TẤT CẢ ${folderWords.length} từ vựng trong thư mục "${folderName}" bắt buộc sau đây:\n${folderWords.join(', ')}${boldInstruction}${strictKnownStr}${constraintsStr}`;

  return { prompt };
}

function cleanStoryBody(raw: string): string {
  if (!raw) return '';
  let cleaned = raw
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*\*\*\*/g, '')
    .replace(/^\s*CONTENT\s*[:：]\s*/i, '')
    .replace(/^\s*```[a-zA-Z]*\s*/gm, '')
    .replace(/^\s*```\s*$/gm, '')
    .trim();

  cleaned = cleaned.replace(
    /\n+(?:---+\s*\n+)?(?:\*{0,2}\s*(?:Ghi chú|Từ vựng mới|Từ phát sinh|Lưu ý|Note)[\s\S]*)$/i,
    ''
  );

  cleaned = cleaned.replace(/([^\r\n])\s+((?:男|女)\s*[:：])/g, '$1\n$2');
  return cleaned.trim();
}

function buildFallbackTitle(content: string, index: number, fallbackFolderName?: string): string {
  const firstSentence = content
    .replace(/^(?:男|女)\s*[:：]\s*/gm, '')
    .split(/[\n。！？!?]/)[0]
    ?.trim();
  if (firstSentence && /[\u4e00-\u9fa5]/.test(firstSentence)) {
    return firstSentence.length > 26 ? `${firstSentence.slice(0, 26)}...` : firstSentence;
  }
  const base = fallbackFolderName ? `Câu chuyện ${fallbackFolderName}` : 'Câu chuyện mới';
  return index > 0 ? `${base} (${index + 1})` : base;
}

export function parseGeneratedLessons(
  rawText: string,
  expectedCount: number,
  fallbackFolderName?: string
): GeneratedLessonItem[] {
  const normalized = (rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const blocks: string[] = [];
  const startMarker = '===LESSON_START===';
  const endMarker = '===LESSON_END===';

  if (normalized.includes(startMarker)) {
    const parts = normalized.split(startMarker).slice(1);
    for (const part of parts) {
      const endIdx = part.indexOf(endMarker);
      const blockBody = (endIdx >= 0 ? part.slice(0, endIdx) : part).trim();
      if (blockBody) blocks.push(blockBody);
    }
  } else if (expectedCount > 1) {
    const splitSections = normalized
      .split(/\n+(?=(?:#{1,4}\s*)?(?:Câu chuyện|Đoạn hội thoại|Bài|Story|\d+\.)\s*\d*)/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (splitSections.length > 1) {
      blocks.push(...splitSections);
    } else {
      blocks.push(normalized);
    }
  } else {
    blocks.push(normalized);
  }

  const parsed: GeneratedLessonItem[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    let title = '';
    let contentSource = block;

    const titleMatch = block.match(/^\s*(?:#{1,4}\s*)?TITLE\s*[:：]\s*(.+)$/im);
    const contentMarkerMatch = block.match(/CONTENT\s*[:：]\s*([\s\S]*)$/i);

    if (titleMatch) {
      title = titleMatch[1]
        .replace(/\*\*/g, '')
        .replace(/^[<"']+|[>"']+$/g, '')
        .trim();
      if (contentMarkerMatch) {
        contentSource = contentMarkerMatch[1];
      } else {
        contentSource = block.replace(titleMatch[0], '');
      }
    } else if (contentMarkerMatch) {
      contentSource = contentMarkerMatch[1];
    } else {
      const lines = block.split('\n');
      const firstLine = lines[0]?.trim() || '';
      if (
        lines.length > 1 &&
        (/^(?:#{1,4}\s*|\*{2})/.test(firstLine) ||
          /^(?:Câu chuyện|Đoạn hội thoại|Story)\s*\d*/i.test(firstLine))
      ) {
        title = firstLine.replace(/^[#*\s]+|[*]+$/g, '').trim();
        contentSource = lines.slice(1).join('\n');
      }
    }

    const cleanedContent = cleanStoryBody(contentSource);
    if (!cleanedContent || !/[\u4e00-\u9fa5]/.test(cleanedContent)) {
      continue;
    }

    const resolvedTitle = title || buildFallbackTitle(cleanedContent, parsed.length, fallbackFolderName);
    parsed.push({
      title: resolvedTitle,
      text: cleanedContent,
    });
  }

  return parsed;
}

export async function generateStoriesStream(params: {
  prompt: string;
  documentContext: string;
  endpoint?: '/api/notebook-chat' | '/api/chat';
  signal?: AbortSignal;
  onProgress?: (partialText: string) => void;
}): Promise<string> {
  const { prompt, documentContext, endpoint = '/api/notebook-chat', signal, onProgress } = params;

  const payload =
    endpoint === '/api/chat'
      ? { history: [], message: prompt }
      : { history: [], message: prompt, documentContext };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Không thể kết nối máy chủ tạo câu chuyện.');
  }

  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let fullText = '';

  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) break;
      fullText += decoder.decode(value, { stream: true });
      onProgress?.(fullText);
    }
    fullText += decoder.decode();
    onProgress?.(fullText);
  } else {
    fullText = await response.text();
    onProgress?.(fullText);
  }

  if (fullText.includes('cần được cấu hình API Key')) {
    throw new Error(fullText.trim());
  }

  return fullText;
}
