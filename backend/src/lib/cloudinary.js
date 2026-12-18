import { v2 as cloudinary } from 'cloudinary';
import { config } from 'dotenv';

config();

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUDNAME,
    api_key: process.env.CLOUDINARY_APIKEY,
    api_secret: process.env.CLOUDINARY_SECRET,
});

/**
 * Injects automatic modern format (WebP/AVIF) & smart quality on Cloudinary delivery URLs
 * so recipients download images 3-6x faster without losing visual clarity.
 */
export function optimizeCloudinaryUrl(secureUrl, { preserveGif = false } = {}) {
    if (typeof secureUrl !== 'string' || !secureUrl.includes('/image/upload/')) {
        return secureUrl;
    }
    if (preserveGif) return secureUrl;
    if (secureUrl.includes('/image/upload/f_auto')) return secureUrl;
    return secureUrl.replace('/image/upload/', '/image/upload/f_auto,q_auto:good/');
}

const IMAGE_DATA_URI_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif|heic|heif|avif);base64,[A-Za-z0-9+/=\s]+$/i;

export function isValidImageDataUri(value) {
    return typeof value === 'string' && value.length <= 15 * 1024 * 1024 && IMAGE_DATA_URI_RE.test(value.trim());
}

/**
 * Validates that a client-supplied pre-uploaded imageUrl belongs to our Cloudinary account.
 */
export function isTrustedCloudinaryUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.length > 1024) return false;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') {
            return false;
        }
        if (parsed.pathname.includes('..') || parsed.pathname.includes('\\')) {
            return false;
        }
        const cloudName = process.env.CLOUDINARY_CLOUDNAME?.trim();
        if (!cloudName) return false;
        return parsed.pathname.startsWith(`/${cloudName}/`);
    } catch {
        return false;
    }
}

/**
 * Streams a raw binary image Buffer directly into Cloudinary (zero base64 overhead,
 * auto-capped at 1600px longest edge and compressed on upload).
 */
export function uploadChatImageBuffer(buffer, contentType = 'image/jpeg') {
    const isGif = typeof contentType === 'string' && contentType.toLowerCase().includes('gif');
    const options = {
        folder: 'chatter/chat-images',
        resource_type: 'image',
        timeout: 25000,
        ...(isGif
            ? {}
            : {
                  quality: 'auto:good',
                  transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
              }),
    };

    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
            if (error || !result?.secure_url) {
                reject(error || new Error('Cloudinary upload failed'));
                return;
            }
            resolve({
                imageUrl: optimizeCloudinaryUrl(result.secure_url, { preserveGif: isGif }),
                width: result.width || null,
                height: result.height || null,
                bytes: result.bytes || buffer.length,
            });
        });
        stream.end(buffer);
    });
}

/**
 * Uploads a legacy data: URI image to Cloudinary with the same 1600px cap & quality optimization.
 */
export async function uploadChatImageDataUri(dataUri) {
    if (!isValidImageDataUri(dataUri)) {
        throw new Error('Invalid image data URI');
    }
    const isGif = dataUri.trim().toLowerCase().startsWith('data:image/gif');
    const result = await cloudinary.uploader.upload(dataUri, {
        folder: 'chatter/chat-images',
        resource_type: 'image',
        timeout: 25000,
        ...(isGif
            ? {}
            : {
                  quality: 'auto:good',
                  transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
              }),
    });
    return optimizeCloudinaryUrl(result.secure_url, { preserveGif: isGif });
}

export default cloudinary;
