import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ClassifyQueryDto {
  @ApiProperty({
    example: 'I would like to return an unopened laptop I bought 2 weeks ago',
    description: 'Customer message to classify',
  })
  @IsString()
  @IsNotEmpty({ message: 'Message is required' })
  @MaxLength(4000, { message: 'Message cannot exceed 4000 characters' })
  message: string;
}
