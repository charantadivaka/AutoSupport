import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { KnowledgeController } from '../knowledge.controller';
import { SearchKnowledgeDto } from './search-knowledge.dto';
import { UploadDocumentDto } from './upload-document.dto';

describe('Knowledge DTO validation & RBAC', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  it('restricts KnowledgeController.search to ADMIN and AGENT roles', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, KnowledgeController.prototype.search);
    expect(roles).toEqual([Role.ADMIN, Role.AGENT]);
  });

  it('accepts valid SearchKnowledgeDto values including threshold=0', async () => {
    const result = await pipe.transform(
      { query: 'return policy', limit: '5', threshold: '0' },
      { type: 'body', metatype: SearchKnowledgeDto },
    );
    expect(result).toEqual({ query: 'return policy', limit: 5, threshold: 0 });
  });

  it('rejects empty query or out-of-range limit/threshold on SearchKnowledgeDto', async () => {
    await expect(
      pipe.transform({ query: '' }, { type: 'body', metatype: SearchKnowledgeDto }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { query: 'refund', limit: 999 },
        { type: 'body', metatype: SearchKnowledgeDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { query: 'refund', threshold: 1.5 },
        { type: 'body', metatype: SearchKnowledgeDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects oversized UploadDocumentDto title', async () => {
    await expect(
      pipe.transform(
        { title: 'a'.repeat(201) },
        { type: 'body', metatype: UploadDocumentDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
