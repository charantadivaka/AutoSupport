import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class SearchKnowledgeDto {
  @ApiProperty({
    example: 'What is the return policy for electronics?',
    description: 'Semantic search query string',
  })
  @IsString()
  @IsNotEmpty({ message: 'Search query cannot be empty' })
  @MaxLength(1000, { message: 'Search query cannot exceed 1000 characters' })
  query: string;

  @ApiPropertyOptional({
    example: 4,
    minimum: 1,
    maximum: 20,
    default: 4,
    description: 'Maximum number of matching chunks to return',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;

  @ApiPropertyOptional({
    example: 0.5,
    minimum: 0,
    maximum: 1,
    default: 0.5,
    description: 'Minimum cosine similarity threshold (0 to 1)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  threshold?: number;
}
