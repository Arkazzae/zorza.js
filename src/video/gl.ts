// zorzajs/video on WebGL 2: level 0 written by texSubImage2D from the picture, the mips by generateMipmap.

import type { Gl } from '../gpu/gl.ts';
import type { GlTexture } from '../gpu/resources.ts';
import type { VideoPicture } from './index.ts';

export function createGlCopy(owner: Gl, texture: GlTexture): (picture: VideoPicture) => boolean {
  const { gl } = owner;
  return (picture) => {
    if (owner.lost) return false;
    gl.bindTexture(gl.TEXTURE_2D, texture.handle);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    // The frame's own colour conversion, which an image upload of the engine's turns off.
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, picture);
      // A texture without mips has none to make.
      gl.generateMipmap(gl.TEXTURE_2D);
    } finally {
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    return true;
  };
}
