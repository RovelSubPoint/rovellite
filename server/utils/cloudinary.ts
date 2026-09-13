// Cloudinary Service Layer
// Single source of truth for Cloudinary interactions. Route handlers never
// construct raw Cloudinary calls themselves — they delegate here.

import type { UploadApiErrorResponse, UploadApiResponse } from 'cloudinary'
import type { Buffer } from 'node:buffer'
import { v2 as cloudinary } from 'cloudinary'
import { createError } from 'h3'

/**
 * Configures the Cloudinary SDK from runtimeConfig.
 *
 * The SDK holds config as module-level state, so this is applied on every call
 * rather than once at boot — it is cheap, and it keeps the util safe to import
 * from anywhere without depending on plugin ordering.
 *
 * @throws 500 when any credential is missing
 */
function configureCloudinary() {
  const { cloudinaryCloudName, cloudinaryApiKey, cloudinaryApiSecret } = useRuntimeConfig()

  if (!cloudinaryCloudName || !cloudinaryApiKey || !cloudinaryApiSecret) {
    throw createError({
      statusCode: 500,
      message: 'Cloudinary credentials are not configured',
    })
  }

  cloudinary.config({
    cloud_name: cloudinaryCloudName,
    api_key: cloudinaryApiKey,
    api_secret: cloudinaryApiSecret,
    secure: true, // always hand back https URLs
  })
}

/**
 * Uploads an image buffer to Cloudinary and returns its CDN URL.
 *
 * Passing a stable `filename` makes the upload idempotent for that folder —
 * re-uploading overwrites the previous asset instead of accumulating orphans.
 *
 * @param fileBuffer Raw image bytes
 * @param folder     Destination folder, e.g. `rovellite/avatars/{uid}`
 * @param filename   Optional public_id within the folder
 * @returns The secure (https) CDN URL of the uploaded asset
 */
export async function uploadImageToCloudinary(
  fileBuffer: Buffer,
  folder: string,
  filename?: string,
): Promise<string> {
  configureCloudinary()

  const result = await new Promise<UploadApiResponse>((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        public_id: filename,
        overwrite: true,
        invalidate: true, // purge the old asset from the CDN edge cache
        resource_type: 'image', // reject anything that is not an image, server-side
      },
      (error: UploadApiErrorResponse | undefined, uploadResult: UploadApiResponse | undefined) => {
        if (error)
          return reject(error)
        if (!uploadResult)
          return reject(new Error('Cloudinary returned an empty upload result'))
        resolve(uploadResult)
      },
    )

    uploadStream.end(fileBuffer)
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown Cloudinary error'
    console.error('[cloudinary] Upload failed:', message)

    throw createError({
      statusCode: 502,
      message: 'Image upload service is temporarily unavailable. Please try again shortly.',
    })
  })

  return result.secure_url
}
