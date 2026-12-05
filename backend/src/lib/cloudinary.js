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

/**
 * Validates that a client-supplied pre-uploaded imageUrl belongs to our Cloudinary account.
 */
export function isTrustedCloudinaryUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed.startsWith('https://res.cloudinary.com/')) return false;
    const cloudName = process.env.CLOUDINARY_CLOUDNAME;
    if (cloudName && !trimmed.startsWith(`https://res.cloudinary.com/${cloudName}/`)) {
        return false;
    }
    return trimmed.length <= 1024;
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
    const isGif = typeof dataUri === 'string' && dataUri.startsWith('data:image/gif');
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
