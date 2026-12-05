import fs from 'node:fs';
import path from 'node:path';

/**
 * Kiểm tra đường dẫn /uploads/... có còn file vật lý trên ổ đĩa không
 * (kiểm tra cả backend/uploads lẫn frontend/public/uploads) để tránh trả về URL 404.
 */
export function resolveExistingUploadUrl(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;

  const uploadsIdx = rawUrl.indexOf('/uploads/');
  if (uploadsIdx !== -1) {
    const relPath = rawUrl.slice(uploadsIdx + '/uploads/'.length).split('?')[0];
    const backendFile = path.join(process.cwd(), 'uploads', relPath);
    const frontendFile = path.resolve(process.cwd(), '..', 'frontend', 'public', 'uploads', relPath);
    if (!fs.existsSync(backendFile) && !fs.existsSync(frontendFile)) {
      return null;
    }
  }

  return rawUrl;
}
