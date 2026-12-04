import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class SubmitFeedbackDto {
  @ApiProperty({
    example: 5,
    minimum: 1,
    maximum: 5,
    description: 'CSAT star rating from 1 (very poor) to 5 (excellent)',
  })
  @Type(() => Number)
  @IsInt({ message: 'Rating must be an integer between 1 and 5' })
  @Min(1, { message: 'Rating must be at least 1' })
  @Max(5, { message: 'Rating cannot exceed 5' })
  rating: number;

  @ApiPropertyOptional({
    example: 'Quick and helpful support!',
    description: 'Optional customer feedback comment',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Feedback comment cannot exceed 2000 characters' })
  comment?: string;
}
