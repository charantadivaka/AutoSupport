import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UploadDocumentDto {
  @ApiPropertyOptional({
    example: 'Standard Return & Warranty Policy 2026',
    description: 'Optional human-readable document title (defaults to filename)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'Document title cannot exceed 200 characters' })
  title?: string;
}
